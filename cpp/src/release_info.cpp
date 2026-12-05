#include "release_info.h"

#include <QJsonArray>
#include <QJsonObject>
#include <QJsonValue>
#include <QRegularExpression>

#include <array>
#include <cstddef>

namespace FunkForge {
namespace {

struct VersionParts {
    std::array<quint64, 3> values{};
};

bool parseVersion(const QString& value, VersionParts* parts) {
    static const QRegularExpression expression(QStringLiteral("^([0-9]{1,9})\\.([0-9]{1,9})\\.([0-9]{1,9})$"));
    const QRegularExpressionMatch match = expression.match(value);
    if (!match.hasMatch()) return false;
    for (int i = 0; i < 3; ++i) {
        bool ok = false;
        const qulonglong number = match.captured(i + 1).toULongLong(&ok);
        if (!ok) return false;
        parts->values[static_cast<std::size_t>(i)] = number;
    }
    return true;
}

bool isOfficialReleaseUrl(const QUrl& url, const QString& tag) {
    return url.isValid()
        && url.scheme().compare(QStringLiteral("https"), Qt::CaseInsensitive) == 0
        && url.host().compare(QStringLiteral("github.com"), Qt::CaseInsensitive) == 0
        && url.userInfo().isEmpty()
        && url.port(-1) == -1
        && url.path() == QStringLiteral("/Makerxm800/FunkForge/releases/tag/%1").arg(tag)
        && url.query().isEmpty()
        && url.fragment().isEmpty();
}

} // namespace

std::optional<NativeReleaseInfo> latestNativeRelease(const QJsonDocument& releases) {
    if (!releases.isArray()) return std::nullopt;

    static const QRegularExpression tagExpression(QStringLiteral("^native-v([0-9]{1,9}\\.[0-9]{1,9}\\.[0-9]{1,9})$"));
    std::optional<NativeReleaseInfo> latest;
    VersionParts latestParts;

    for (const QJsonValue& value : releases.array()) {
        if (!value.isObject()) continue;
        const QJsonObject release = value.toObject();
        if (release.value(QStringLiteral("draft")).toBool() || release.value(QStringLiteral("prerelease")).toBool()) continue;

        const QString tag = release.value(QStringLiteral("tag_name")).toString();
        const QRegularExpressionMatch tagMatch = tagExpression.match(tag);
        if (!tagMatch.hasMatch()) continue;

        VersionParts parts;
        const QString version = tagMatch.captured(1);
        if (!parseVersion(version, &parts)) continue;
        const QUrl url(release.value(QStringLiteral("html_url")).toString());
        if (!isOfficialReleaseUrl(url, tag)) continue;

        if (!latest || parts.values > latestParts.values) {
            latest = NativeReleaseInfo{version, url};
            latestParts = parts;
        }
    }
    return latest;
}

} // namespace FunkForge
