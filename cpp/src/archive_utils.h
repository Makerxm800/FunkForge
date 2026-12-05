#pragma once

#include <filesystem>
#include <optional>
#include <string>

namespace FunkForge {

// Validates an untrusted archive member and returns a normalized relative path.
// Absolute paths, drive paths, parent traversal, NULs and alternate data streams
// are rejected before any file is created.
std::optional<std::filesystem::path> safeArchiveRelativePath(const std::string& rawName);

// Extracts ZIP and ZIP64 archives into an empty staging directory, creating it
// if needed. Symlink destinations, non-empty folders, encrypted entries,
// unsupported entries and symbolic links in the archive are rejected. Every
// file is CRC-checked by miniz while it is streamed to disk.
bool extractZipSafely(const std::filesystem::path& archivePath,
                      const std::filesystem::path& destination,
                      std::string* error = nullptr);

// Removes one redundant wrapper folder (e.g. MyMod/assets -> assets).
bool unwrapSingleTopLevelFolder(const std::filesystem::path& directory,
                                std::string* error = nullptr);

} // namespace FunkForge
