#pragma once

#include "gamebanana_client.h"
#include "mod_info.h"

#include <QMainWindow>
#include <QMap>
#include <QPixmap>
#include <QPointer>

class QComboBox;
class QGraphicsOpacityEffect;
class QLabel;
class QLineEdit;
class QListWidget;
class QPushButton;
class QPropertyAnimation;
class QStackedWidget;
class QTimer;
class QToolButton;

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
    void configureModList(QListWidget* list);
    void rebuildModList(QListWidget* list);
    void setGridView(bool grid, bool persist = true);
    void animatePageTransition();
    void updateGameLaunchButton();
    void launchGame();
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
    QWidget* viewToggle_ = nullptr;
    QToolButton* gridViewButton_ = nullptr;
    QToolButton* listViewButton_ = nullptr;
    QGraphicsOpacityEffect* pagesOpacity_ = nullptr;
    QPropertyAnimation* pageTransition_ = nullptr;
    QLabel* resultsLabel_ = nullptr;
    QLabel* pageTitle_ = nullptr;
    QLabel* pageSubtitle_ = nullptr;
    QLabel* folderLabel_ = nullptr;
    QLabel* connectionLabel_ = nullptr;
    QPushButton* installedButton_ = nullptr;
    QPushButton* launchGameButton_ = nullptr;
    QLabel* discoverEmpty_ = nullptr;
    QLabel* installedEmpty_ = nullptr;
    QLabel* historyEmpty_ = nullptr;
    QPushButton* loadMoreButton_ = nullptr;
    QTimer* searchTimer_ = nullptr;
    QString modsFolder_;
    QString gameExe_;
    QString page_ = QStringLiteral("discover");
    QString query_;
    QString sort_ = QStringLiteral("downloads");
    int pageNumber_ = 1;
    bool gridView_ = true;
    bool animationsEnabled_ = true;
    bool moreResults_ = false;
    quint64 activeListRequest_ = 0;
    QMap<QString, QPixmap> imageCache_;
};

} // namespace FunkForge
