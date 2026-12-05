#include "archive_utils.h"
#include "miniz.h"

#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>

namespace fs = std::filesystem;

[[noreturn]] void fail(const std::string& message) {
    std::cerr << "FAIL: " << message << '\n';
    std::exit(1);
}

void require(bool condition, const std::string& message) {
    if (!condition) fail(message);
}

struct Entry {
    std::string name;
    std::string contents;
};

void createZip(const fs::path& path, const std::vector<Entry>& entries) {
    mz_zip_archive archive{};
    require(mz_zip_writer_init_file(&archive, path.string().c_str(), 0) != 0, "create test ZIP");
    for (const auto& entry : entries) {
        require(mz_zip_writer_add_mem(&archive, entry.name.c_str(), entry.contents.data(),
                                      entry.contents.size(), MZ_BEST_COMPRESSION) != 0,
                "add test ZIP entry " + entry.name);
    }
    require(mz_zip_writer_finalize_archive(&archive) != 0, "finalize test ZIP");
    require(mz_zip_writer_end(&archive) != 0, "close test ZIP");
}

std::string readText(const fs::path& path) {
    std::ifstream file(path, std::ios::binary);
    return std::string(std::istreambuf_iterator<char>(file), std::istreambuf_iterator<char>());
}

int main() {
    using FunkForge::safeArchiveRelativePath;
    require(safeArchiveRelativePath("mods/assets/notes.txt").has_value(), "accept normal nested path");
    require(safeArchiveRelativePath("mods\\assets\\notes.txt").has_value(), "normalize Windows separators");
    require(!safeArchiveRelativePath("../outside.txt"), "reject parent traversal");
    require(!safeArchiveRelativePath("mods/../../outside.txt"), "reject nested parent traversal");
    require(!safeArchiveRelativePath("mods/assets//"), "reject ambiguous repeated separators");
    require(!safeArchiveRelativePath("..\\outside.txt"), "reject Windows parent traversal");
    require(!safeArchiveRelativePath("/absolute/path"), "reject absolute path");
    require(!safeArchiveRelativePath("C:\\outside.txt"), "reject drive paths");
    require(!safeArchiveRelativePath("mods/file.txt:stream"), "reject alternate data streams");
    require(!safeArchiveRelativePath("CON.txt"), "reject Windows device filenames");
    require(!safeArchiveRelativePath("folder./file.txt"), "reject Windows-normalized path components");
    require(!safeArchiveRelativePath("bad*name.txt"), "reject cross-platform-invalid filename characters");
    require(!safeArchiveRelativePath(std::string("bad\0name", 8)), "reject embedded NUL");

    const fs::path tempRoot = fs::temp_directory_path() / "funkforge-archive-utils-test";
    std::error_code ec;
    fs::remove_all(tempRoot, ec);
    fs::create_directories(tempRoot);

    const fs::path goodZip = tempRoot / "good.zip";
    createZip(goodZip, {{"My Mod/assets/data.txt", "safe contents"},
                        {"My Mod/readme.txt", "read me"}});
    const fs::path extracted = tempRoot / "extracted";
    std::string error;
    require(FunkForge::extractZipSafely(goodZip, extracted, &error), "extract safe archive: " + error);
    require(readText(extracted / "My Mod/assets/data.txt") == "safe contents", "preserve nested file contents");
    require(FunkForge::unwrapSingleTopLevelFolder(extracted, &error), "unwrap archive root: " + error);
    require(fs::exists(extracted / "assets/data.txt"), "unwrap only redundant wrapper folder");
    require(!fs::exists(extracted / "My Mod"), "remove wrapper folder after unwrap");

    const fs::path badZip = tempRoot / "bad.zip";
    createZip(badZip, {{"safe/file.txt", "looks fine"}, {"../../outside.txt", "escape attempt"}});
    const fs::path badDestination = tempRoot / "bad-destination";
    error.clear();
    require(!FunkForge::extractZipSafely(badZip, badDestination, &error), "refuse malicious archive path");
    require(!error.empty(), "provide a useful path-safety error");
    require(!fs::exists(tempRoot / "outside.txt"), "never write outside the staging folder");

    const fs::path nonEmpty = tempRoot / "non-empty";
    fs::create_directories(nonEmpty);
    std::ofstream(nonEmpty / "keep.txt") << "keep";
    error.clear();
    require(!FunkForge::extractZipSafely(goodZip, nonEmpty, &error), "refuse a non-empty staging folder");
    require(fs::exists(nonEmpty / "keep.txt"), "leave pre-existing user files untouched");

    const fs::path outside = tempRoot / "outside-directory";
    const fs::path linkedDestination = tempRoot / "linked-destination";
    fs::create_directories(outside);
    fs::create_directory_symlink(outside, linkedDestination, ec);
    if (!ec) {
        error.clear();
        require(!FunkForge::extractZipSafely(goodZip, linkedDestination, &error), "refuse a symbolic-link destination");
        require(fs::is_empty(outside), "never extract through a staging-folder symlink");
    }

    fs::remove_all(tempRoot, ec);
    std::cout << "Archive safety tests passed.\n";
    return 0;
}
