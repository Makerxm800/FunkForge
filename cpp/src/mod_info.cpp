#include "mod_info.h"

#include <QDateTime>
#include <QJsonValue>
#include <QRegularExpression>
#include <QTextDocument>
#include <QUrlQuery>

#include <algorithm>
#include <cmath>
#include <limits>

namespace FunkForge {
namespace {

QString stringValue(const QJsonValue& value, const QString& fallback = {}) {
    if (value.isString()) return value.toString();
    if (value.isDouble()) {
        const double number = value.toDouble();
        if (!std::isfinite(number) || number < 0 || std::floor(number) != number
            || number >= static_cast<double>(std::numeric_limits<qint64>::max())) return fallback;
        return QString::number(static_cast<qint64>(number));
    }
    return fallback;
}

std::optional<qint64> numberField(const QJsonObject& object, const QString& key) {
    if (!object.contains(key) || object.value(key).isNull() || object.value(key).isUndefined()) return std::nullopt;
    const QJsonValue value = object.value(key);
    bool ok = false;
    qint64 number = 0;
    if (value.isDouble()) {
        const double real = value.toDouble();
        if (!std::isfinite(real) || real < 0 || std::floor(real) != real
            || real >= static_cast<double>(std::numeric_limits<qint64>::max())) return std::nullopt;
        number = static_cast<qint64>(real);
        ok = true;
    } else if (value.isString()) {
        number = value.toString().toLongLong(&ok);
    }
    return ok && number >= 0 ? std::optional<qint64>(number) : std::nullopt;
}

std::optional<qint64> firstNumberField(const QJsonObject& object, const QStringList& keys) {
    for (const QString& key : keys) {
        const auto value = numberField(object, key);
        if (value) return value;
    }
    return std::nullopt;
}

QString modelSlug(const QString& model) {
    if (model.compare(QStringLiteral("Tool"), Qt::CaseInsensitive) == 0) return QStringLiteral("tools");
    if (model.compare(QStringLiteral("Sound"), Qt::CaseInsensitive) == 0) return QStringLiteral("sounds");
    if (model.compare(QStringLiteral("Wip"), Qt::CaseInsensitive) == 0) return QStringLiteral("wips");
    return QStringLiteral("mods");
}

void addCountMetric(QVector<ModMetric>& metrics,
                    const QJsonObject& record,
                    const QStringList& fieldNames,
                    const QString& icon,
                    const QString& label) {
    const auto number = firstNumberField(record, fieldNames);
    if (number) metrics.push_back({icon, label, formatCount(*number)});
}

QString previewUrl(const QJsonObject& image) {
    QString base = stringValue(image.value(QStringLiteral("_sBaseUrl"))).trimmed();
    QString file = stringValue(image.value(QStringLiteral("_sFile"))).trimmed();
    if (base.isEmpty() || file.isEmpty()) return {};
    while (base.endsWith('/')) base.chop(1);
    while (file.startsWith('/')) file.remove(0, 1);
    const QUrl url(base + QLatin1Char('/') + file);
    if (!url.isValid() || url.scheme() != QStringLiteral("https")) return {};
    return url.toString();
}

QJsonArray objectValues(const QJsonValue& value) {
    if (value.isArray()) return value.toArray();
    QJsonArray result;
    if (value.isObject()) {
        const QJsonObject object = value.toObject();
        for (const QString& key : object.keys()) result.push_back(object.value(key));
    }
    return result;
}

} // namespace

QString formatCount(qint64 value) {
    if (value < 1'000) return QString::number(value);
    const double scaled = value >= 1'000'000
        ? static_cast<double>(value) / 1'000'000.0
        : static_cast<double>(value) / 1'000.0;
    QString formatted = QString::number(scaled, 'f', 1);
    if (formatted.endsWith(QStringLiteral(".0"))) formatted.chop(2);
    return formatted + (value >= 1'000'000 ? QStringLiteral("M") : QStringLiteral("k"));
}

QString formatGameBananaDate(qint64 unixSeconds) {
    if (unixSeconds <= 0) return {};
    return QDateTime::fromSecsSinceEpoch(unixSeconds).toLocalTime().toString(QStringLiteral("MMM d, yyyy"));
}

QString detectEngine(const QString& text) {
    const QString value = text.toCaseFolded();
    if (value.contains(QStringLiteral("psych"))) return QStringLiteral("Psych Engine");
    if (value.contains(QStringLiteral("kade"))) return QStringLiteral("Kade Engine");
    if (value.contains(QStringLiteral("codename"))) return QStringLiteral("Codename Engine");
    if (value.contains(QStringLiteral("forever"))) return QStringLiteral("Forever Engine");
    if (value.contains(QStringLiteral("andromeda"))) return QStringLiteral("Andromeda Engine");
    if (value.contains(QStringLiteral("v-slice")) || value.contains(QStringLiteral("vslice"))
        || value.contains(QStringLiteral("vanilla"))) return QStringLiteral("V-Slice");
    if (value.contains(QStringLiteral("fps plus"))) return QStringLiteral("FPS Plus");
    if (value.contains(QStringLiteral("mic'd up")) || value.contains(QStringLiteral("micdup"))) return QStringLiteral("Mic'd Up");
    return QStringLiteral("Other");
}

ModInfo ModInfo::fromGameBanana(const QJsonObject& record, const QString& fallbackModel) {
    ModInfo result;
    result.raw = record;
    result.id = stringValue(record.value(QStringLiteral("_idRow")));
    static const QRegularExpression numericRowId(QStringLiteral("^[0-9]{1,12}$"));
    if (!numericRowId.match(result.id).hasMatch()) result.id.clear();
    result.model = stringValue(record.value(QStringLiteral("_sModelName")), fallbackModel);
    result.name = stringValue(record.value(QStringLiteral("_sName")), QStringLiteral("Untitled"));
    result.engine = detectEngine(result.name);

    const QJsonObject submitter = record.value(QStringLiteral("_aSubmitter")).toObject();
    result.author = stringValue(submitter.value(QStringLiteral("_sName")), QStringLiteral("Unknown"));
    result.url = stringValue(record.value(QStringLiteral("_sProfileUrl")));
    const QUrl profileUrl(result.url);
    if (!profileUrl.isValid() || profileUrl.scheme() != QStringLiteral("https")
        || profileUrl.host().compare(QStringLiteral("gamebanana.com"), Qt::CaseInsensitive) != 0) {
        result.url.clear();
    }
    if (result.url.isEmpty() && !result.id.isEmpty()) {
        result.url = QStringLiteral("https://gamebanana.com/%1/%2").arg(modelSlug(result.model), result.id);
    }

    const auto added = numberField(record, QStringLiteral("_tsDateAdded"));
    const auto modified = numberField(record, QStringLiteral("_tsDateModified"));
    if (added && *added > 0) result.added = *added;
    if (modified && *modified > 0) result.modified = *modified;

    const QString submitterName = result.author.toCaseFolded().trimmed();
    static const QStringList officialAuthors = {
        QStringLiteral("ninjamuffin99"), QStringLiteral("phantomarcade"),
        QStringLiteral("phantomarcade3k"), QStringLiteral("evilsk8r"),
        QStringLiteral("kawaisprite"), QStringLiteral("funkin' crew"),
        QStringLiteral("funkin crew"), QStringLiteral("the funkin crew"),
    };
    result.official = officialAuthors.contains(submitterName);

    addCountMetric(result.metrics, record, {QStringLiteral("_nDownloadCount")}, QStringLiteral("↓"), QStringLiteral("Downloads"));
    addCountMetric(result.metrics, record, {QStringLiteral("_nLikeCount")}, QStringLiteral("♥"), QStringLiteral("Likes"));
    addCountMetric(result.metrics, record, {QStringLiteral("_nViewCount")}, QStringLiteral("◉"), QStringLiteral("Views"));
    addCountMetric(result.metrics, record,
                   {QStringLiteral("_nFavoriteCount"), QStringLiteral("_nFavoritedCount"), QStringLiteral("_nFavoritesCount"),
                    QStringLiteral("_nFavouriteCount"), QStringLiteral("_nFavouritesCount")},
                   QStringLiteral("♡"), QStringLiteral("Favorites"));
    addCountMetric(result.metrics, record,
                   {QStringLiteral("_nSubscriberCount"), QStringLiteral("_nFollowerCount")},
                   QStringLiteral("♧"), QStringLiteral("Subscribers"));
    addCountMetric(result.metrics, record, {QStringLiteral("_nCommentCount")}, QStringLiteral("▤"), QStringLiteral("Comments"));

    if (result.added) {
        result.metrics.push_back({QStringLiteral("▦"), QStringLiteral("Published"), formatGameBananaDate(*result.added)});
    }
    if (result.modified && (!result.added || *result.modified != *result.added)) {
        result.metrics.push_back({QStringLiteral("↻"), QStringLiteral("Updated"), formatGameBananaDate(*result.modified)});
    }

    const QJsonObject media = record.value(QStringLiteral("_aPreviewMedia")).toObject();
    const QJsonArray previewImages = media.value(QStringLiteral("_aImages")).toArray();
    for (const QJsonValue& value : previewImages) {
        const QString image = previewUrl(value.toObject());
        if (!image.isEmpty()) result.images.push_back(image);
    }
    return result;
}

ModInfo ModInfo::fromInstalledFolder(const QString& folderPath,
                                     const QString& displayName,
                                     qint64 bytes,
                                     const QJsonObject& metadata,
                                     const QString& preview) {
    ModInfo result;
    result.local = true;
    result.directory = folderPath;
    result.name = displayName;
    result.author = QStringLiteral("Installed locally");
    result.installedBytes = bytes;
    result.previewPath = preview;
    result.sourceId = stringValue(metadata.value(QStringLiteral("sourceId")));
    result.raw = metadata;
    result.engine = detectEngine(displayName);
    const qint64 installedAt = metadata.value(QStringLiteral("installedAt")).toVariant().toLongLong();
    if (installedAt > 0) result.added = installedAt / 1000;
    return result;
}

QString ModInfo::cardStats() const {
    if (local) {
        QStringList values{QStringLiteral("Installed locally")};
        if (installedBytes > 0) values.push_back(QStringLiteral("📦 %1").arg(formatCount(installedBytes / 1024) + QStringLiteral(" KB")));
        if (added) values.push_back(QStringLiteral("▦ %1").arg(formatGameBananaDate(*added)));
        return values.join(QStringLiteral("   ·   "));
    }
    QStringList values;
    values.push_back(QStringLiteral("👤 %1").arg(author));
    for (const ModMetric& metric : metrics) {
        if (metric.label == QStringLiteral("Updated")) continue;
        values.push_back(QStringLiteral("%1 %2 %3").arg(metric.icon, metric.value, metric.label.toLower()));
    }
    return values.join(QStringLiteral("   ·   "));
}

QJsonArray recordsFromGameBanana(const QJsonDocument& document, bool* more, int perPage) {
    QJsonArray records;
    bool hasMore = false;
    if (document.isArray()) {
        records = document.array();
        hasMore = records.size() >= perPage;
    } else if (document.isObject()) {
        const QJsonObject root = document.object();
        records = objectValues(root.value(QStringLiteral("_aRecords")));
        const QJsonObject metadata = root.value(QStringLiteral("_aMetadata")).toObject();
        if (metadata.contains(QStringLiteral("_bIsComplete"))) {
            hasMore = !metadata.value(QStringLiteral("_bIsComplete")).toBool(false);
        } else {
            hasMore = records.size() >= perPage;
        }
    }
    if (more) *more = hasMore;
    return records;
}

bool isGameBananaDownloadUrl(const QUrl& url) {
    const QString host = url.host().toLower();
    const int port = url.port(-1);
    return url.isValid()
        && url.scheme().compare(QStringLiteral("https"), Qt::CaseInsensitive) == 0
        && url.userInfo().isEmpty()
        && (host == QStringLiteral("gamebanana.com") || host.endsWith(QStringLiteral(".gamebanana.com")))
        && (port == -1 || port == 443);
}

QVector<ModFile> filesFromProfile(const QJsonObject& profile) {
    QVector<ModFile> files;
    const QJsonArray rawFiles = objectValues(profile.value(QStringLiteral("_aFiles")));
    static const QRegularExpression validFileId(QStringLiteral("^[0-9]{1,12}$"));
    for (const QJsonValue& entry : rawFiles) {
        const QJsonObject file = entry.toObject();
        const QString fileId = stringValue(file.value(QStringLiteral("_idRow")), stringValue(file.value(QStringLiteral("_idFileRow"))));
        const QString url = stringValue(file.value(QStringLiteral("_sDownloadUrl"))).trimmed();
        QUrl downloadUrl(url);
        if (!isGameBananaDownloadUrl(downloadUrl) && validFileId.match(fileId).hasMatch()) {
            downloadUrl = QUrl(QStringLiteral("https://gamebanana.com/dl/%1").arg(fileId));
        }
        if (!isGameBananaDownloadUrl(downloadUrl)) continue;

        ModFile result;
        result.id = fileId;
        result.name = stringValue(file.value(QStringLiteral("_sFile")), stringValue(file.value(QStringLiteral("_sFilename"))));
        if (result.name.isEmpty()) result.name = fileId.isEmpty() ? QStringLiteral("Download") : QStringLiteral("File %1").arg(fileId);
        result.url = downloadUrl;
        result.size = static_cast<quint64>(std::max<qint64>(0, numberField(file, QStringLiteral("_nFilesize")).value_or(0)));
        result.added = numberField(file, QStringLiteral("_tsDateAdded")).value_or(0);
        files.push_back(result);
    }
    std::sort(files.begin(), files.end(), [](const ModFile& left, const ModFile& right) {
        if (left.added != right.added) return left.added > right.added;
        return left.size > right.size;
    });
    return files;
}

QString plainDescription(const QString& html) {
    QString safeHtml = html;
    safeHtml.remove(QRegularExpression(QStringLiteral("<script\\b[^>]*>[\\s\\S]*?</script>"), QRegularExpression::CaseInsensitiveOption));
    safeHtml.remove(QRegularExpression(QStringLiteral("<style\\b[^>]*>[\\s\\S]*?</style>"), QRegularExpression::CaseInsensitiveOption));
    QTextDocument document;
    document.setHtml(safeHtml);
    QString text = document.toPlainText();
    text.replace(QChar(0x00A0), QLatin1Char(' '));
    return text.trimmed();
}

} // namespace FunkForge
