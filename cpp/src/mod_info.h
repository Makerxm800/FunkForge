#pragma once

#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QMetaType>
#include <QUrl>
#include <QVector>
#include <QString>
#include <QStringList>

#include <optional>

namespace FunkForge {

struct ModMetric {
    QString icon;
    QString label;
    QString value;
};

struct ModInfo {
    QString id;
    QString model = QStringLiteral("Mod");
    QString name;
    QString author;
    QString url;
    QString engine;
    bool official = false;
    bool local = false;
    QString directory;
    QString previewPath;
    QString sourceId;
    qint64 installedBytes = 0;
    std::optional<qint64> added;
    std::optional<qint64> modified;
    QVector<QString> images;
    QVector<ModMetric> metrics;
    QJsonObject raw;

    static ModInfo fromGameBanana(const QJsonObject& record, const QString& fallbackModel = QStringLiteral("Mod"));
    static ModInfo fromInstalledFolder(const QString& folderPath,
                                       const QString& displayName,
                                       qint64 bytes,
                                       const QJsonObject& metadata,
                                       const QString& preview = QString());
    QString cardStats() const;
};

struct ModFile {
    QString id;
    QString name;
    QUrl url;
    quint64 size = 0;
    qint64 added = 0;
};

QJsonArray recordsFromGameBanana(const QJsonDocument& document, bool* more = nullptr, int perPage = 48);
QVector<ModFile> filesFromProfile(const QJsonObject& profile);
bool isGameBananaDownloadUrl(const QUrl& url);
QString plainDescription(const QString& html);
QString formatCount(qint64 value);
QString formatGameBananaDate(qint64 unixSeconds);
QString detectEngine(const QString& text);

} // namespace FunkForge

Q_DECLARE_METATYPE(FunkForge::ModInfo)
