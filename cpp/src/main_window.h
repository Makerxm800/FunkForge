#pragma once

#include "gamebanana_client.h"
#include "mod_info.h"

#include <QMainWindow>
#include <QMap>
#include <QPixmap>
#include <QPointer>

class QComboBox;
class QLabel;
class QLineEdit;
class QListWidget;
class QPushButton;
class QStackedWidget;
class QTimer;

namespace FunkForge {

class MainWindow final : public QMainWindow {
public:
    explicit MainWindow(QWidget* parent = nullptr);

private:
    void buildUi();
    void setPage(const QString& page);
    void loadDiscover(bool reset = true);
    void loadInstalled();
    void loadHistory();
    void appendRemoteRecords(const QJsonArray& records, bool more, const QString& error, bool append);
    void addCard(QListWidget* list, const ModInfo& item);
    void openDetails(const ModInfo& item);
    void openSettings();
    void chooseModsFolder();
    void updateFolderLabel();
    void updateConnection(const QString& message, bool error = false);
    void loadImage(const QString& url);
    void applyImage(const QString& url, const QPixmap& pixmap);
    void recordHistory(const QString& kind, const QString& name, const QString& detail = {});
    QString historyFile() const;
    QString applicationVersion() const;

    GameBananaClient* client_ = nullptr;
    QStackedWidget* pages_ = nullptr;
    QListWidget* discoverList_ = nullptr;
    QListWidget* installedList_ = nullptr;
    QListWidget* historyList_ = nullptr;
    QLineEdit* searchEdit_ = nullptr;
    QComboBox* sortCombo_ = nullptr;
    QLabel* resultsLabel_ = nullptr;
    QLabel* pageTitle_ = nullptr;
    QLabel* pageSubtitle_ = nullptr;
    QLabel* folderLabel_ = nullptr;
    QLabel* connectionLabel_ = nullptr;
    QPushButton* installedButton_ = nullptr;
    QLabel* discoverEmpty_ = nullptr;
    QLabel* installedEmpty_ = nullptr;
    QLabel* historyEmpty_ = nullptr;
    QPushButton* loadMoreButton_ = nullptr;
    QTimer* searchTimer_ = nullptr;
    QString modsFolder_;
    QString page_ = QStringLiteral("discover");
    QString query_;
    QString sort_ = QStringLiteral("downloads");
    int pageNumber_ = 1;
    bool moreResults_ = false;
    quint64 activeListRequest_ = 0;
    QMap<QString, QPixmap> imageCache_;
};

} // namespace FunkForge
