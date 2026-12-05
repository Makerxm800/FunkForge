#include "gamebanana_client.h"

#include "archive_utils.h"

#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QNetworkRequest>
#include <QRegularExpression>
#include <QSaveFile>
#include <QStandardPaths>
#include <QTemporaryFile>
#include <QTimer>
#include <QUrlQuery>
#include <QUuid>
#include <QtConcurrent/QtConcurrentRun>
#include <QFutureWatcher>

#include <algorithm>
#include <filesystem>
#include <fstream>
#include <memory>

#ifndef FUNKFORGE_VERSION
#define FUNKFORGE_VERSION "2.1.0"
#endif

namespace FunkForge {
namespace {
namespace fs = std::filesystem;
constexpr int kPageSize = 48;
constexpr qint64 kMaxImageBytes = 20 * 1024 * 1024;
const QString kGameBananaApi = QStringLiteral("https://gamebanana.com/apiv11");
const QString kGameId = QStringLiteral("8694");

QString errorFromNetwork(QNetworkReply* reply, int status) {
    if (status > 0) return QStringLiteral("GameBanana returned HTTP %1").arg(status);
    if (reply->error() != QNetworkReply::NoError) return reply->errorString();
    return QStringLiteral("The server returned no response");
}

QString toSafeLeaf(QString value, const QString& fallback) {
    value.replace('\\', '/');
    value = QFileInfo(value).fileName();
    value.remove(QRegularExpression(QStringLiteral("[<>:\"/\\\\|?*\\x00-\\x1F]")));
    value = value.trimmed();
    while (value.endsWith('.') || value.endsWith(' ')) value.chop(1);
    if (value.isEmpty() || value == QStringLiteral(".") || value == QStringLiteral("..")) {
        value = fallback;
        value.replace('\\', '/');
        value = QFileInfo(value).fileName();
        value.remove(QRegularExpression(QStringLiteral("[<>:\"/\\\\|?*\\x00-\\x1F]")));
        value = value.trimmed();
        while (value.endsWith('.') || value.endsWith(' ')) value.chop(1);
        if (value.isEmpty() || value == QStringLiteral(".") || value == QStringLiteral("..")) value = QStringLiteral("download.bin");
    }
    if (value.size() > 180) value = value.left(180).trimmed();
    const QString stem = value.section('.', 0, 0).toUpper();
    static const QRegularExpression reserved(QStringLiteral("^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$"));
    if (reserved.match(stem).hasMatch()) value.prepend('_');
    return value;
}

QString safeModFolderName(QString value) {
    value.remove(QRegularExpression(QStringLiteral("[<>:\"/\\\\|?*\\x00-\\x1F]")));
    value = value.trimmed();
    while (value.endsWith('.') || value.endsWith(' ')) value.chop(1);
    if (value.isEmpty() || value == QStringLiteral(".") || value == QStringLiteral("..")) value = QStringLiteral("mod");
    if (value.size() > 120) value = value.left(120).trimmed();
    while (value.endsWith('.') || value.endsWith(' ')) value.chop(1);
    if (value.isEmpty()) value = QStringLiteral("mod");
    const QString stem = value.section('.', 0, 0).toUpper();
    static const QRegularExpression reserved(QStringLiteral("^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$"));
    if (reserved.match(stem).hasMatch()) value.prepend('_');
    return value;
}

fs::path toFilesystemPath(const QString& path) {
#ifdef _WIN32
    return fs::path(path.toStdWString());
#else
    const QByteArray utf8 = path.toUtf8();
    return fs::u8path(utf8.constData(), utf8.constData() + utf8.size());
#endif
}

QString fromFilesystemPath(const fs::path& path) {
#ifdef _WIN32
    return QString::fromStdWString(path.wstring());
#else
    const std::u8string value = path.u8string();
    return QString::fromUtf8(reinterpret_cast<const char*>(value.data()), static_cast<qsizetype>(value.size()));
#endif
}

bool isHtmlResponse(const QByteArray& preview, const QByteArray& contentType) {
    if (contentType.toLower().contains("text/html") || contentType.toLower().contains("application/xhtml")) return true;
    QByteArray start = preview;
    if (start.startsWith("\xEF\xBB\xBF")) start.remove(0, 3);
    start = start.trimmed().toLower();
    return start.startsWith("<!doctype html") || start.startsWith("<html")
        || start.startsWith("<head") || start.startsWith("<body");
}

QString fileNameFromHeaders(const QByteArray& contentDisposition) {
    const QString header = QString::fromLatin1(contentDisposition);
    QRegularExpression encoded(QStringLiteral("filename\\*\\s*=\\s*UTF-8''([^;]+)"), QRegularExpression::CaseInsensitiveOption);
    auto match = encoded.match(header);
    if (match.hasMatch()) {
        QString name = match.captured(1).trimmed();
        if (name.startsWith('"') && name.endsWith('"')) name = name.mid(1, name.size() - 2);
        return QUrl::fromPercentEncoding(name.toLatin1());
    }
    QRegularExpression plain(QStringLiteral("filename\\s*=\\s*(?:\"([^\"]+)\"|([^;]+))"), QRegularExpression::CaseInsensitiveOption);
    match = plain.match(header);
    if (match.hasMatch()) return (match.captured(1).isEmpty() ? match.captured(2) : match.captured(1)).trimmed();
    return {};
}

QString archiveError(const std::string& error) {
    return QString::fromUtf8(error.data(), static_cast<qsizetype>(error.size()));
}

InstallOutcome installDownloadedFile(const QString& temporaryFile,
                                     const QString& modsFolder,
                                     const ModInfo& mod,
                                     QString originalName,
                                     qint64 downloadedSize,
                                     bool isArchive,
                                     const QString& uniqueToken) {
    InstallOutcome result;
    result.downloadName = originalName;
    result.downloadSize = downloadedSize;
    const fs::path root = toFilesystemPath(modsFolder);
    const fs::path download = toFilesystemPath(temporaryFile);
    const fs::path stage = root / (".funkforge-install-" + uniqueToken.toStdString());
    std::error_code ec;

    if (modsFolder.trimmed().isEmpty()) {
        result.error = QStringLiteral("Choose a Mods folder in Settings before installing.");
        return result;
    }
    fs::create_directories(root, ec);
    if (ec) {
        result.error = QStringLiteral("Could not create the Mods folder: %1").arg(QString::fromLocal8Bit(ec.message().c_str()));
        return result;
    }
    fs::create_directory(stage, ec);
    if (ec) {
        result.error = QStringLiteral("Could not prepare a safe install folder: %1").arg(QString::fromLocal8Bit(ec.message().c_str()));
        return result;
    }

    auto cleanup = [&] {
        std::error_code ignored;
        fs::remove_all(stage, ignored);
    };
    if (isArchive) {
        std::string error;
        if (!extractZipSafely(download, stage, &error)) {
            cleanup();
            result.error = archiveError(error);
            return result;
        }
        if (!unwrapSingleTopLevelFolder(stage, &error)) {
            cleanup();
            result.error = archiveError(error);
            return result;
        }
    } else {
        originalName = toSafeLeaf(originalName, mod.name + QStringLiteral(".bin"));
        const fs::path targetFile = stage / toFilesystemPath(originalName);
        fs::copy_file(download, targetFile, fs::copy_options::none, ec);
        if (ec) {
            cleanup();
            result.error = QStringLiteral("Could not copy the original download into the Mods folder: %1")
                .arg(QString::fromLocal8Bit(ec.message().c_str()));
            return result;
        }
    }

    QJsonObject metadata;
    metadata.insert(QStringLiteral("installedAt"), QDateTime::currentMSecsSinceEpoch());
    metadata.insert(QStringLiteral("sourceId"), mod.id);
    metadata.insert(QStringLiteral("sourceName"), mod.name);
    metadata.insert(QStringLiteral("sourceUrl"), mod.url);
    metadata.insert(QStringLiteral("downloadName"), originalName);
    metadata.insert(QStringLiteral("downloadSize"), downloadedSize);
    metadata.insert(QStringLiteral("archiveType"), isArchive ? QStringLiteral("zip") : QString());
    QSaveFile metadataFile(fromFilesystemPath(stage / ".funkforge_meta.json"));
    if (!metadataFile.open(QIODevice::WriteOnly)
        || metadataFile.write(QJsonDocument(metadata).toJson(QJsonDocument::Indented)) < 0
        || !metadataFile.commit()) {
        cleanup();
        result.error = QStringLiteral("Could not save the install record. The install was rolled back.");
        return result;
    }

    const QString safeName = safeModFolderName(mod.name);
    fs::path finalPath;
    bool reserved = false;
    for (int suffix = 1; suffix <= 10'000; ++suffix) {
        const QString candidateName = suffix == 1
            ? safeName : QStringLiteral("%1 (%2)").arg(safeName).arg(suffix);
        const fs::path candidate = root / toFilesystemPath(candidateName);
        std::error_code createError;
        if (fs::create_directory(candidate, createError)) {
            finalPath = candidate;
            reserved = true;
            break;
        }
        if (createError) {
            std::error_code existsError;
            if (fs::exists(candidate, existsError) && !existsError) continue;
            cleanup();
            result.error = QStringLiteral("Could not reserve an install folder: %1")
                .arg(QString::fromLocal8Bit(createError.message().c_str()));
            return result;
        }
    }
    if (!reserved) {
        cleanup();
        result.error = QStringLiteral("Could not choose a unique install folder name.");
        return result;
    }

    // Reserve the destination without ever replacing an existing user folder.
    // The hidden marker makes the directory invisible to library scans until
    // every staged file has been moved successfully.
    const fs::path markerPath = finalPath / toFilesystemPath(QStringLiteral(".funkforge-installing-%1").arg(uniqueToken));
    {
        std::ofstream marker(markerPath, std::ios::binary | std::ios::out);
        if (!marker) {
            std::error_code ignored;
            fs::remove_all(finalPath, ignored);
            cleanup();
            result.error = QStringLiteral("Could not reserve a safe install folder.");
            return result;
        }
    }
    for (const auto& entry : fs::directory_iterator(stage, ec)) {
        if (ec) break;
        fs::rename(entry.path(), finalPath / entry.path().filename(), ec);
        if (ec) break;
    }
    if (ec) {
        std::error_code ignored;
        fs::remove_all(finalPath, ignored);
        cleanup();
        result.error = QStringLiteral("Could not finish the install safely: %1").arg(QString::fromLocal8Bit(ec.message().c_str()));
        return result;
    }
    fs::remove(markerPath, ec);
    if (ec) {
        std::error_code ignored;
        fs::remove_all(finalPath, ignored);
        cleanup();
        result.error = QStringLiteral("Could not finalize the install folder: %1").arg(QString::fromLocal8Bit(ec.message().c_str()));
        return result;
    }
    fs::remove(stage, ec);
    if (ec) {
        std::error_code ignored;
        fs::remove_all(finalPath, ignored);
        cleanup();
        result.error = QStringLiteral("Could not finish the install cleanup: %1").arg(QString::fromLocal8Bit(ec.message().c_str()));
        return result;
    }
    result.ok = true;
    result.name = fromFilesystemPath(finalPath.filename());
    result.directory = fromFilesystemPath(finalPath);
    return result;
}

QString normalizedSearchModel(QJsonObject record, const QString& fallback) {
    QString model = record.value(QStringLiteral("_sModelName")).toString();
    if (model.isEmpty()) model = fallback;
    return model;
}

} // namespace

GameBananaClient::GameBananaClient(QObject* parent) : QObject(parent), manager_(this) {}

QUrl GameBananaClient::apiUrl(const QString& endpoint, const QList<QPair<QString, QString>>& query) const {
    QUrl url(kGameBananaApi + QLatin1Char('/') + endpoint);
    QUrlQuery parameters;
    for (const auto& pair : query) parameters.addQueryItem(pair.first, pair.second);
    url.setQuery(parameters);
    return url;
}

void GameBananaClient::getJson(const QUrl& url, JsonCallback callback, int attempt) {
    QNetworkRequest request(url);
    request.setHeader(QNetworkRequest::UserAgentHeader, QStringLiteral("FunkForge/%1").arg(QStringLiteral(FUNKFORGE_VERSION)));
    request.setRawHeader("Accept", "application/json");
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::NoLessSafeRedirectPolicy);
    request.setTransferTimeout(20'000);

    QNetworkReply* reply = manager_.get(request);
    connect(reply, &QNetworkReply::finished, this, [this, reply, callback = std::move(callback), attempt]() mutable {
        const QByteArray body = reply->readAll();
        const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        const bool retryable = reply->error() != QNetworkReply::NoError || status == 429 || status >= 500;
        if (retryable && attempt < 1) {
            const QUrl retryUrl = reply->url();
            reply->deleteLater();
            QTimer::singleShot(400, this, [this, retryUrl, callback = std::move(callback), attempt]() mutable {
                getJson(retryUrl, std::move(callback), attempt + 1);
            });
            return;
        }

        if (reply->error() != QNetworkReply::NoError || status != 200) {
            const QString error = errorFromNetwork(reply, status);
            reply->deleteLater();
            callback({}, error);
            return;
        }
        QJsonParseError parseError;
        const QJsonDocument document = QJsonDocument::fromJson(body, &parseError);
        reply->deleteLater();
        if (parseError.error != QJsonParseError::NoError) {
            callback({}, QStringLiteral("GameBanana returned invalid JSON: %1").arg(parseError.errorString()));
            return;
        }
        callback(document, {});
    });
}

quint64 GameBananaClient::browse(int page, const QString& sort) {
    const quint64 requestId = ++nextListRequest_;
    const int safePage = std::max(1, page);
    const QString apiSort = sort == QStringLiteral("likes") ? QStringLiteral("Generic_MostLiked")
        : sort == QStringLiteral("new") ? QStringLiteral("Generic_Newest")
        : sort == QStringLiteral("updated") ? QStringLiteral("Generic_LastUpdated")
        : sort == QStringLiteral("name") ? QStringLiteral("Generic_Alphabetical")
        : QStringLiteral("Generic_MostDownloaded");
    const auto query = QList<QPair<QString, QString>>{
        {QStringLiteral("_nPerpage"), QString::number(kPageSize)},
        {QStringLiteral("_nPage"), QString::number(safePage)},
        {QStringLiteral("_aFilters[Generic_Game]"), kGameId},
        {QStringLiteral("_sSort"), apiSort},
    };
    const QUrl primaryUrl = apiUrl(QStringLiteral("Mod/Index"), query);
    getJson(primaryUrl, [this, requestId, safePage](const QJsonDocument& document, const QString& error) {
        bool more = false;
        const QJsonArray records = recordsFromGameBanana(document, &more, kPageSize);
        if ((!error.isEmpty() || records.isEmpty()) && safePage == 1) {
            const QUrl fallback = apiUrl(QStringLiteral("Game/%1/Subfeed").arg(kGameId), {
                {QStringLiteral("_nPage"), QString::number(safePage)},
                {QStringLiteral("_nPerpage"), QString::number(kPageSize)},
                {QStringLiteral("_sSort"), QStringLiteral("default")},
            });
            getJson(fallback, [this, requestId, error](const QJsonDocument& backup, const QString& backupError) {
                bool backupMore = false;
                QJsonArray mods = recordsFromGameBanana(backup, &backupMore, kPageSize);
                QJsonArray filtered;
                for (const QJsonValue& value : mods) {
                    const QJsonObject record = value.toObject();
                    if (record.value(QStringLiteral("_sModelName")).toString(QStringLiteral("Mod")) == QStringLiteral("Mod")) filtered.push_back(record);
                }
                if (filtered.isEmpty() && !backupError.isEmpty()) {
                    emit browseFinished(requestId, {}, false, error.isEmpty() ? backupError : error + QStringLiteral("; fallback: ") + backupError);
                } else {
                    emit browseFinished(requestId, filtered, backupMore, {});
                }
            });
            return;
        }
        QJsonArray filtered;
        for (const QJsonValue& value : records) {
            const QJsonObject record = value.toObject();
            if (record.value(QStringLiteral("_sModelName")).toString(QStringLiteral("Mod")) == QStringLiteral("Mod")) filtered.push_back(record);
        }
        emit browseFinished(requestId, filtered, more, error);
    });
    return requestId;
}

quint64 GameBananaClient::search(const QString& query, int page) {
    const QString cleanQuery = query.trimmed();
    if (cleanQuery.isEmpty()) return browse(page, QStringLiteral("downloads"));
    const quint64 requestId = ++nextListRequest_;
    struct SearchBatch {
        int remaining = 3;
        bool more = false;
        QJsonArray records;
        QSet<QString> seen;
        QStringList errors;
    };
    auto batch = std::make_shared<SearchBatch>();
    const int safePage = std::max(1, page);
    const QStringList models{QStringLiteral("Mod"), QStringLiteral("Tool"), QStringLiteral("Sound")};
    for (const QString& model : models) {
        const QUrl url = apiUrl(QStringLiteral("Util/Search/Results"), {
            {QStringLiteral("_sModelName"), model},
            {QStringLiteral("_sSearchString"), cleanQuery},
            {QStringLiteral("_idGameRow"), kGameId},
            {QStringLiteral("_nPerpage"), QString::number(kPageSize)},
            {QStringLiteral("_nPage"), QString::number(safePage)},
        });
        getJson(url, [this, requestId, batch, model](const QJsonDocument& document, const QString& error) {
            if (!error.isEmpty()) batch->errors.push_back(error);
            bool more = false;
            const QJsonArray records = recordsFromGameBanana(document, &more, kPageSize);
            batch->more = batch->more || more;
            for (const QJsonValue& value : records) {
                QJsonObject record = value.toObject();
                const QString resolvedModel = normalizedSearchModel(record, model);
                record.insert(QStringLiteral("_sModelName"), resolvedModel);
                const QString id = record.value(QStringLiteral("_idRow")).toVariant().toString();
                const QString key = resolvedModel + QLatin1Char(':') + (id.isEmpty() ? record.value(QStringLiteral("_sName")).toString() : id);
                if (batch->seen.contains(key)) continue;
                batch->seen.insert(key);
                batch->records.push_back(record);
            }
            --batch->remaining;
            if (batch->remaining == 0) {
                const QString errorMessage = batch->records.isEmpty() && !batch->errors.isEmpty()
                    ? batch->errors.join(QStringLiteral("; ")) : QString();
                emit searchFinished(requestId, batch->records, batch->more, errorMessage);
            }
        });
    }
    return requestId;
}

quint64 GameBananaClient::fetchDetails(const QString& model, const QString& id) {
    const quint64 requestId = ++nextDetailsRequest_;
    static const QSet<QString> allowedModels{QStringLiteral("Mod"), QStringLiteral("Tool"), QStringLiteral("Sound"), QStringLiteral("Wip")};
    static const QRegularExpression numericId(QStringLiteral("^[0-9]{1,12}$"));
    if (!allowedModels.contains(model) || !numericId.match(id).hasMatch()) {
        QTimer::singleShot(0, this, [this, requestId] { emit detailsFinished(requestId, {}, QStringLiteral("Invalid GameBanana item identifier.")); });
        return requestId;
    }
    getJson(apiUrl(QStringLiteral("%1/%2/ProfilePage").arg(model, id)), [this, requestId](const QJsonDocument& document, const QString& error) {
        emit detailsFinished(requestId, document.object(), error);
    });
    return requestId;
}

void GameBananaClient::fetchImage(const QString& imageUrl) {
    const QUrl url(imageUrl);
    if (!url.isValid() || url.scheme() != QStringLiteral("https") || imageRequests_.contains(imageUrl)) return;
    imageRequests_.insert(imageUrl);
    QNetworkRequest request(url);
    request.setHeader(QNetworkRequest::UserAgentHeader, QStringLiteral("FunkForge/%1").arg(QStringLiteral(FUNKFORGE_VERSION)));
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::NoLessSafeRedirectPolicy);
    request.setTransferTimeout(20'000);
    QNetworkReply* reply = manager_.get(request);
    connect(reply, &QNetworkReply::metaDataChanged, this, [reply] {
        const qint64 length = reply->header(QNetworkRequest::ContentLengthHeader).toLongLong();
        if (length > kMaxImageBytes) reply->abort();
    });
    connect(reply, &QNetworkReply::finished, this, [this, reply, imageUrl] {
        const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        const QByteArray bytes = reply->readAll();
        QString error;
        if (reply->error() != QNetworkReply::NoError || status != 200) error = errorFromNetwork(reply, status);
        else if (bytes.isEmpty() || bytes.size() > kMaxImageBytes) error = QStringLiteral("Preview image is empty or too large.");
        reply->deleteLater();
        imageRequests_.remove(imageUrl);
        emit imageLoaded(imageUrl, error.isEmpty() ? bytes : QByteArray(), error);
    });
}

void GameBananaClient::install(const ModInfo& mod, const ModFile& file, const QString& modsFolder) {
    if (!isGameBananaDownloadUrl(file.url)) {
        emit installFinished({false, {}, {}, {}, 0, QStringLiteral("GameBanana did not provide a secure download URL.")});
        return;
    }
    const QString cache = QStandardPaths::writableLocation(QStandardPaths::CacheLocation);
    if (!QDir().mkpath(cache)) {
        emit installFinished({false, {}, {}, {}, 0, QStringLiteral("Could not create the temporary download folder.")});
        return;
    }
    auto* temporary = new QTemporaryFile(QDir(cache).filePath(QStringLiteral("funkforge-download-XXXXXX")), this);
    temporary->setAutoRemove(false);
    if (!temporary->open()) {
        temporary->deleteLater();
        emit installFinished({false, {}, {}, {}, 0, QStringLiteral("Could not create a temporary download file.")});
        return;
    }

    struct DownloadState {
        QTemporaryFile* file = nullptr;
        ModInfo mod;
        ModFile selectedFile;
        QString modsFolder;
        QByteArray preview;
        qint64 received = 0;
        QString writeError;
    };
    auto state = std::make_shared<DownloadState>();
    state->file = temporary;
    state->mod = mod;
    state->selectedFile = file;
    state->modsFolder = modsFolder;

    QNetworkRequest request(file.url);
    request.setHeader(QNetworkRequest::UserAgentHeader, QStringLiteral("FunkForge/%1").arg(QStringLiteral(FUNKFORGE_VERSION)));
    request.setRawHeader("Accept", "*/*");
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::NoLessSafeRedirectPolicy);
    request.setTransferTimeout(180'000);
    QNetworkReply* reply = manager_.get(request);

    auto consume = [state, reply] {
        const QByteArray bytes = reply->readAll();
        if (bytes.isEmpty()) return;
        if (state->preview.size() < 512) {
            state->preview.append(bytes.left(512 - state->preview.size()));
        }
        const qint64 written = state->file->write(bytes);
        if (written != bytes.size()) {
            state->writeError = QStringLiteral("The downloaded file could not be saved to disk.");
            reply->abort();
            return;
        }
        state->received += written;
    };
    connect(reply, &QIODevice::readyRead, this, consume);
    connect(reply, &QNetworkReply::downloadProgress, this, [this](qint64 received, qint64 total) {
        emit installProgress(received, total);
    });
    connect(reply, &QNetworkReply::finished, this, [this, reply, state, consume] {
        consume();
        const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        const QByteArray contentType = reply->rawHeader("Content-Type");
        const QByteArray contentDisposition = reply->rawHeader("Content-Disposition");
        const QUrl finalUrl = reply->url();
        QString error = state->writeError;
        if (error.isEmpty() && (reply->error() != QNetworkReply::NoError || status != 200)) error = errorFromNetwork(reply, status);
        if (error.isEmpty() && !isGameBananaDownloadUrl(finalUrl)) {
            error = QStringLiteral("GameBanana redirected outside its secure download servers; install canceled.");
        }
        if (error.isEmpty() && state->received <= 0) error = QStringLiteral("GameBanana returned an empty file.");
        if (error.isEmpty() && isHtmlResponse(state->preview, contentType)) {
            error = QStringLiteral("GameBanana returned a web page instead of a file. Open the source page and choose a real download.");
        }
        QString originalName = fileNameFromHeaders(contentDisposition);
        if (originalName.isEmpty()) {
            const QString urlFileName = finalUrl.fileName();
            static const QRegularExpression genericDownloadName(QStringLiteral("^(dl|download|[0-9]+)$"),
                                                                 QRegularExpression::CaseInsensitiveOption);
            originalName = urlFileName.isEmpty() || genericDownloadName.match(urlFileName).hasMatch()
                ? state->selectedFile.name : urlFileName;
        }
        if (originalName.isEmpty()) originalName = state->selectedFile.name;
        originalName = toSafeLeaf(originalName, toSafeLeaf(state->selectedFile.name, state->mod.name + QStringLiteral(".bin")));
        const QString extension = QFileInfo(originalName).suffix().toLower();
        const bool zipMagic = state->preview.size() >= 4
            && state->preview[0] == 'P' && state->preview[1] == 'K'
            && (state->preview[2] == 0x03 || state->preview[2] == 0x05 || state->preview[2] == 0x07)
            && (state->preview[3] == 0x04 || state->preview[3] == 0x06 || state->preview[3] == 0x08);
        const bool expectsZip = extension == QStringLiteral("zip")
            || contentType.toLower().contains("application/zip")
            || contentType.toLower().contains("application/x-zip");
        if (error.isEmpty() && (extension == QStringLiteral("7z") || extension == QStringLiteral("rar"))) {
            error = QStringLiteral("This file is a %1 archive. Choose a ZIP download from GameBanana to install it here.").arg(extension.toUpper());
        }
        if (error.isEmpty() && expectsZip && !zipMagic) {
            error = QStringLiteral("The selected file was not a valid ZIP archive. Try again or open its GameBanana page.");
        }
        const bool isArchive = zipMagic || expectsZip;
        if (error.isEmpty() && !isArchive && extension.isEmpty()) {
            error = QStringLiteral("GameBanana did not return a usable filename for this download.");
        }

        state->file->flush();
        state->file->close();
        const QString temporaryPath = state->file->fileName();
        state->file->deleteLater();
        reply->deleteLater();
        if (!error.isEmpty()) {
            QFile::remove(temporaryPath);
            emit installFinished({false, {}, {}, originalName, state->received, error});
            return;
        }

        const QString token = QUuid::createUuid().toString(QUuid::WithoutBraces);
        auto* watcher = new QFutureWatcher<InstallOutcome>(this);
        connect(watcher, &QFutureWatcher<InstallOutcome>::finished, this, [this, watcher, temporaryPath] {
            const InstallOutcome outcome = watcher->result();
            QFile::remove(temporaryPath);
            watcher->deleteLater();
            emit installFinished(outcome);
        });
        watcher->setFuture(QtConcurrent::run([temporaryPath, modsFolder = state->modsFolder,
                                               mod = state->mod, originalName,
                                               downloadedSize = state->received, isArchive, token] {
            return installDownloadedFile(temporaryPath, modsFolder, mod, originalName,
                                         downloadedSize, isArchive, token);
        }));
    });
}

void GameBananaClient::checkLatestRelease(const QString& currentVersion) {
    Q_UNUSED(currentVersion);
    QUrl url(QStringLiteral("https://api.github.com/repos/Makerxm800/FunkForge/releases/latest"));
    QNetworkRequest request(url);
    request.setHeader(QNetworkRequest::UserAgentHeader, QStringLiteral("FunkForge/%1").arg(QStringLiteral(FUNKFORGE_VERSION)));
    request.setRawHeader("Accept", "application/vnd.github+json");
    request.setRawHeader("X-GitHub-Api-Version", "2022-11-28");
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::NoLessSafeRedirectPolicy);
    request.setTransferTimeout(20'000);
    QNetworkReply* reply = manager_.get(request);
    connect(reply, &QNetworkReply::finished, this, [this, reply] {
        const QByteArray body = reply->readAll();
        const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        QString latest;
        QString releaseUrl;
        QString error;
        if (reply->error() != QNetworkReply::NoError || status != 200) {
            error = QStringLiteral("Could not check GitHub Releases: %1").arg(errorFromNetwork(reply, status));
        } else {
            QJsonParseError parseError;
            const QJsonDocument document = QJsonDocument::fromJson(body, &parseError);
            const QJsonObject release = document.object();
            const QString tag = release.value(QStringLiteral("tag_name")).toString();
            const QString url = release.value(QStringLiteral("html_url")).toString();
            static const QRegularExpression stableVersion(QStringLiteral("^v?(\\d+)\\.(\\d+)\\.(\\d+)$"));
            if (parseError.error != QJsonParseError::NoError || !stableVersion.match(tag).hasMatch()
                || !url.startsWith(QStringLiteral("https://github.com/Makerxm800/FunkForge/releases/"))) {
                error = QStringLiteral("GitHub returned invalid release information.");
            } else {
                latest = tag.startsWith('v') ? tag.mid(1) : tag;
                releaseUrl = url;
            }
        }
        reply->deleteLater();
        emit updateChecked(latest, releaseUrl, error);
    });
}

} // namespace FunkForge
