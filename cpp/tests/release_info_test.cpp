#include "release_info.h"

#include <QCoreApplication>
#include <QJsonArray>
#include <QJsonObject>

#include <cstdlib>
#include <iostream>

[[noreturn]] void fail(const char* message) {
    std::cerr << "FAIL: " << message << '\n';
    std::exit(1);
}

void require(bool condition, const char* message) {
    if (!condition) fail(message);
}

QJsonObject release(const QString& tag, const QString& url,
                    bool draft = false, bool prerelease = false) {
    return {
        {QStringLiteral("tag_name"), tag},
        {QStringLiteral("html_url"), url},
        {QStringLiteral("draft"), draft},
        {QStringLiteral("prerelease"), prerelease},
    };
}

int main(int argc, char* argv[]) {
    QCoreApplication app(argc, argv);

    const QJsonDocument releases(QJsonArray{
        release(QStringLiteral("v2.9.0"), QStringLiteral("https://github.com/Makerxm800/FunkForge/releases/tag/v2.9.0")),
        release(QStringLiteral("native-v2.0.8"), QStringLiteral("https://github.com/Makerxm800/FunkForge/releases/tag/native-v2.0.8")),
        release(QStringLiteral("native-v2.1.0"), QStringLiteral("https://github.com/Makerxm800/FunkForge/releases/tag/native-v2.1.0")),
        release(QStringLiteral("native-v2.2.0"), QStringLiteral("https://github.com/Makerxm800/FunkForge/releases/tag/native-v2.2.0")),
        release(QStringLiteral("native-v3.0.0"), QStringLiteral("https://github.com/Makerxm800/FunkForge/releases/tag/native-v3.0.0"), false, true),
        release(QStringLiteral("native-v9.0.0"), QStringLiteral("https://github.com/Makerxm800/FunkForge/releases/tag/native-v9.0.0"), true, false),
        release(QStringLiteral("native-v8.0.0"), QStringLiteral("https://evil.example/releases/tag/native-v8.0.0")),
        release(QStringLiteral("native-v2.2"), QStringLiteral("https://github.com/Makerxm800/FunkForge/releases/tag/native-v2.2")),
    });
    const auto latest = FunkForge::latestNativeRelease(releases);
    require(latest.has_value(), "select an available stable native release");
    require(latest->version == QStringLiteral("2.2.0"), "ignore Electron, draft, prerelease, malformed, and untrusted releases");
    require(latest->url.toString() == QStringLiteral("https://github.com/Makerxm800/FunkForge/releases/tag/native-v2.2.0"),
            "return the official native release page");
    require(!FunkForge::latestNativeRelease(QJsonDocument(QJsonArray{})).has_value(),
            "return no release when the feed has no valid stable native entries");
    require(!FunkForge::latestNativeRelease(QJsonDocument(QJsonObject{})).has_value(),
            "reject a malformed release-feed shape");

    std::cout << "Native release-selection tests passed.\n";
    return 0;
}
