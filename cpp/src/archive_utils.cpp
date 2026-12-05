#include "archive_utils.h"

#include "miniz.h"

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <limits>
#include <set>
#include <stdexcept>
#include <string_view>
#include <system_error>
#include <vector>

#ifdef _WIN32
#include <io.h>
#endif

namespace FunkForge {
namespace fs = std::filesystem;
namespace {
constexpr std::uint64_t kMaxArchiveEntries = 100'000;
constexpr std::uint64_t kMaxExpandedBytes = 16ull * 1024ull * 1024ull * 1024ull;

void setError(std::string* out, const std::string& message) {
    if (out) *out = message;
}

bool pathStartsWith(const fs::path& path, const fs::path& root) {
    auto pathIt = path.begin();
    auto rootIt = root.begin();
    for (; rootIt != root.end(); ++rootIt, ++pathIt) {
        if (pathIt == path.end() || *pathIt != *rootIt) return false;
    }
    return true;
}

struct ZipInput {
    FILE* file = nullptr;
    mz_zip_archive archive{};
    bool initialized = false;

    ~ZipInput() {
        if (initialized) mz_zip_reader_end(&archive);
        if (file) std::fclose(file);
    }
};

bool openZip(const fs::path& filePath, ZipInput& input, std::string* error) {
#ifdef _WIN32
    input.file = _wfopen(filePath.c_str(), L"rb");
#else
    input.file = std::fopen(filePath.c_str(), "rb");
#endif
    if (!input.file) {
        setError(error, "could not open the downloaded ZIP archive");
        return false;
    }
#ifdef _WIN32
    if (_fseeki64(input.file, 0, SEEK_END) != 0) {
#else
    if (fseeko(input.file, 0, SEEK_END) != 0) {
#endif
        setError(error, "could not inspect the ZIP archive size");
        return false;
    }
#ifdef _WIN32
    const auto length = _ftelli64(input.file);
#else
    const auto length = ftello(input.file);
#endif
    if (length <= 0) {
        setError(error, "the ZIP archive is empty or unreadable");
        return false;
    }
    if (std::fseek(input.file, 0, SEEK_SET) != 0) {
        setError(error, "could not rewind the ZIP archive");
        return false;
    }
    if (!mz_zip_reader_init_cfile(&input.archive, input.file,
                                  static_cast<mz_uint64>(length), 0)) {
        setError(error, "invalid ZIP archive: " + std::string(mz_zip_get_error_string(mz_zip_get_last_error(&input.archive))));
        return false;
    }
    input.initialized = true;
    return true;
}

struct FileSink {
    std::ofstream stream;
};

size_t writeZipChunk(void* opaque, mz_uint64 offset, const void* data, size_t size) {
    auto* sink = static_cast<FileSink*>(opaque);
    if (offset > static_cast<mz_uint64>(std::numeric_limits<std::streamoff>::max())) return 0;
    sink->stream.seekp(static_cast<std::streamoff>(offset), std::ios::beg);
    if (!sink->stream) return 0;
    sink->stream.write(static_cast<const char*>(data), static_cast<std::streamsize>(size));
    return sink->stream ? size : 0;
}

std::string zipFileName(mz_zip_archive* archive, mz_uint index) {
    const mz_uint required = mz_zip_reader_get_filename(archive, index, nullptr, 0);
    if (required == 0 || required > 1'048'576) return {};
    std::vector<char> buffer(static_cast<std::size_t>(required) + 1, '\0');
    const mz_uint written = mz_zip_reader_get_filename(archive, index, buffer.data(), static_cast<mz_uint>(buffer.size()));
    if (written == 0) return {};
    return std::string(buffer.data());
}

} // namespace

std::optional<fs::path> safeArchiveRelativePath(const std::string& rawName) {
    if (rawName.empty() || rawName.find('\0') != std::string::npos) return std::nullopt;

    std::string normalized = rawName;
    std::replace(normalized.begin(), normalized.end(), '\\', '/');
    if (normalized.front() == '/' || normalized.rfind("//", 0) == 0) return std::nullopt;
    if (normalized.size() >= 2
        && ((normalized[0] >= 'A' && normalized[0] <= 'Z')
            || (normalized[0] >= 'a' && normalized[0] <= 'z'))
        && normalized[1] == ':') return std::nullopt;

    std::string safe;
    safe.reserve(normalized.size());
    std::size_t start = 0;
    while (start <= normalized.size()) {
        const auto slash = normalized.find('/', start);
        const auto end = slash == std::string::npos ? normalized.size() : slash;
        const std::string_view part(normalized.data() + start, end - start);
        if (part == "..") return std::nullopt;
        if (part.find(':') != std::string_view::npos) return std::nullopt;
        if (!part.empty() && part != "." && (part.back() == '.' || part.back() == ' ')) return std::nullopt;
        if (part.find_first_of("<>\"|?*") != std::string_view::npos) return std::nullopt;
        for (unsigned char c : part) {
            if (c < 0x20 || c == 0x7f) return std::nullopt;
        }
        std::string deviceStem(part.substr(0, part.find('.')));
        std::transform(deviceStem.begin(), deviceStem.end(), deviceStem.begin(), [](unsigned char c) {
            return static_cast<char>(std::toupper(c));
        });
        static const std::set<std::string> reservedDeviceNames{"CON", "PRN", "AUX", "NUL"};
        if (reservedDeviceNames.contains(deviceStem)
            || (deviceStem.size() == 4 && (deviceStem.compare(0, 3, "COM") == 0 || deviceStem.compare(0, 3, "LPT") == 0)
                && deviceStem[3] >= '1' && deviceStem[3] <= '9')) return std::nullopt;
        if (!part.empty() && part != ".") {
            if (!safe.empty()) safe.push_back('/');
            safe.append(part.data(), part.size());
        } else if (part.empty() && end != normalized.size()) {
            // Reject ambiguous repeated separators; normal ZIP directory names
            // have exactly one trailing slash, handled below.
            if (!(end + 1 == normalized.size() && (end == 0 || normalized[end - 1] != '/'))) return std::nullopt;
        }
        if (slash == std::string::npos) break;
        start = slash + 1;
    }
    if (safe.empty()) return std::nullopt;
    return fs::u8path(safe);
}

bool extractZipSafely(const fs::path& archivePath,
                      const fs::path& destination,
                      std::string* error) {
    std::error_code ec;
    fs::create_directories(destination, ec);
    if (ec) {
        setError(error, "could not create the temporary install folder: " + ec.message());
        return false;
    }
    const fs::file_status destinationStatus = fs::symlink_status(destination, ec);
    if (ec || fs::is_symlink(destinationStatus) || !fs::is_directory(destinationStatus)) {
        setError(error, "the temporary install folder must be a real directory, not a symbolic link");
        return false;
    }
    const fs::path root = fs::canonical(destination, ec);
    if (ec) {
        setError(error, "could not resolve the temporary install folder");
        return false;
    }
    if (!fs::is_empty(root, ec) || ec) {
        setError(error, "the temporary install folder must be empty");
        return false;
    }

    ZipInput input;
    if (!openZip(archivePath, input, error)) return false;

    const mz_uint count = mz_zip_reader_get_num_files(&input.archive);
    if (count == 0) {
        setError(error, "the ZIP archive contains no entries");
        return false;
    }
    if (count > kMaxArchiveEntries) {
        setError(error, "the ZIP archive has too many entries to install safely");
        return false;
    }

    std::uint64_t expandedBytes = 0;
    std::uint64_t filesWritten = 0;
    std::set<fs::path> writtenPaths;
    for (mz_uint index = 0; index < count; ++index) {
        mz_zip_archive_file_stat stat{};
        if (!mz_zip_reader_file_stat(&input.archive, index, &stat)) {
            setError(error, "could not read ZIP entry metadata");
            return false;
        }
        const std::string name = zipFileName(&input.archive, index);
        const auto relative = safeArchiveRelativePath(name);
        if (!relative) {
            setError(error, "the ZIP contains an unsafe file path");
            return false;
        }
        if (stat.m_is_encrypted || !stat.m_is_supported) {
            setError(error, "encrypted or unsupported ZIP entries are not supported");
            return false;
        }

        const auto unixType = static_cast<std::uint16_t>((stat.m_external_attr >> 16) & 0xF000u);
        if (unixType == 0xA000u) {
            setError(error, "ZIP files containing symbolic links are not supported");
            return false;
        }
        if (unixType != 0 && unixType != 0x8000u && unixType != 0x4000u) {
            setError(error, "ZIP contains a special file type that cannot be installed safely");
            return false;
        }

        const fs::path output = (root / *relative).lexically_normal();
        if (!pathStartsWith(output, root) || output == root) {
            setError(error, "the ZIP contains a path outside the install folder");
            return false;
        }
        if (stat.m_is_directory) {
            fs::create_directories(output, ec);
            if (ec) {
                setError(error, "could not create a folder from the ZIP: " + ec.message());
                return false;
            }
            continue;
        }

        if (stat.m_uncomp_size > kMaxExpandedBytes - expandedBytes) {
            setError(error, "the ZIP expands beyond the safe 16 GiB install limit");
            return false;
        }
        expandedBytes += stat.m_uncomp_size;
        fs::create_directories(output.parent_path(), ec);
        if (ec) {
            setError(error, "could not create an install folder: " + ec.message());
            return false;
        }
        if (fs::exists(output, ec) || ec || !writtenPaths.insert(output).second) {
            setError(error, "the ZIP contains duplicate file paths");
            return false;
        }

        FileSink sink;
        sink.stream.open(output, std::ios::binary | std::ios::out | std::ios::trunc);
        if (!sink.stream) {
            setError(error, "could not write an extracted mod file");
            return false;
        }
        if (!mz_zip_reader_extract_to_callback(&input.archive, index, writeZipChunk, &sink, 0)) {
            sink.stream.close();
            setError(error, "a ZIP file failed its integrity check: "
                             + std::string(mz_zip_get_error_string(mz_zip_get_last_error(&input.archive))));
            return false;
        }
        sink.stream.flush();
        const bool writeOk = static_cast<bool>(sink.stream);
        sink.stream.close();
        if (!writeOk) {
            setError(error, "could not finish writing an extracted mod file");
            return false;
        }
        ++filesWritten;
    }

    if (filesWritten == 0) {
        setError(error, "the ZIP archive contains no files");
        return false;
    }
    return true;
}

bool unwrapSingleTopLevelFolder(const fs::path& directory, std::string* error) {
    std::error_code ec;
    std::vector<fs::directory_entry> visible;
    for (const auto& entry : fs::directory_iterator(directory, ec)) {
        if (ec) break;
        const auto name = entry.path().filename().u8string();
        if (!name.empty() && name.front() == u'.') continue;
        visible.push_back(entry);
    }
    if (ec) {
        setError(error, "could not inspect extracted files: " + ec.message());
        return false;
    }
    if (visible.size() != 1 || !visible.front().is_directory(ec) || ec) return true;

    const fs::path inner = visible.front().path();
    const fs::path temporary = directory / ".funkforge-unwrapping";
    fs::rename(inner, temporary, ec);
    if (ec) {
        setError(error, "could not remove the extra folder level: " + ec.message());
        return false;
    }
    for (const auto& entry : fs::directory_iterator(temporary, ec)) {
        if (ec) break;
        const fs::path target = directory / entry.path().filename();
        fs::rename(entry.path(), target, ec);
        if (ec) break;
    }
    if (!ec) fs::remove(temporary, ec);
    if (ec) {
        setError(error, "could not finish reorganizing the extracted files: " + ec.message());
        return false;
    }
    return true;
}

} // namespace FunkForge
