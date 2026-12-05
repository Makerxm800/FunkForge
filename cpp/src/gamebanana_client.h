#pragma once

#include "mod_info.h"

#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QObject>
#include <QJsonDocument>
#include <QJsonObject>
#include <QTemporaryFile>
#include <QSet>
#include <QUrl>

#include <functional>
#include <memory>

namespace FunkForge {

struct InstallOutcome {
    bool ok = false;
    QString name;
    QString directory;
    QString downloadName;
    qint64 downloadSize = 0;
    QString error;
};

class GameBananaClient final : public QObject {
    Q_OBJECT
public:
    explicit GameBananaClient(QObject* parent = nullptr);

    quint64 browse(int page, const QString& sort);
    quint64 search(const QString& query, int page);
    quint64 fetchDetails(const QString& model, const QString& id);
    void fetchImage(const QString& url);
    void install(const ModInfo& mod, const ModFile& file, const QString& modsFolder);
    void checkLatestRelease(const QString& currentVersion);

signals:
    void browseFinished(quint64 requestId, const QJsonArray& records, bool more, const QString& error);
    void searchFinished(quint64 requestId, const QJsonArray& records, bool more, const QString& error);
    void detailsFinished(quint64 requestId, const QJsonObject& profile, const QString& error);
    void imageLoaded(const QString& url, const QByteArray& bytes, const QString& error);
    void installProgress(qint64 received, qint64 total);
    void installFinished(const FunkForge::InstallOutcome& outcome);
    void updateChecked(const QString& latestVersion, const QString& releaseUrl, const QString& error);

private:
    using JsonCallback = std::function<void(const QJsonDocument&, const QString&)>;
    void getJson(const QUrl& url, JsonCallback callback, int attempt = 0);
    QUrl apiUrl(const QString& endpoint, const QList<QPair<QString, QString>>& query = {}) const;

    QNetworkAccessManager manager_;
    quint64 nextDetailsRequest_ = 0;
    quint64 nextListRequest_ = 0;
    QSet<QString> imageRequests_;
};

} // namespace FunkForge

Q_DECLARE_METATYPE(FunkForge::InstallOutcome)
