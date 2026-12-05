#pragma once

#include <QJsonDocument>
#include <QUrl>
#include <QString>

#include <optional>

namespace FunkForge {

struct NativeReleaseInfo {
    QString version;
    QUrl url;
};

std::optional<NativeReleaseInfo> latestNativeRelease(const QJsonDocument& releases);

} // namespace FunkForge
