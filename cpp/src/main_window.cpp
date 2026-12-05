#include "main_window.h"

#include <QAbstractAnimation>
#include <QAbstractButton>
#include <QApplication>
#include <QButtonGroup>
#include <QCheckBox>
#include <QComboBox>
#include <QGraphicsOpacityEffect>
#include <QKeyEvent>
#include <QPropertyAnimation>
#include <QResizeEvent>
#include <QScrollArea>
#include <QScrollBar>
#include <QSizePolicy>
#include <QDateTime>
#include <QDesktopServices>
#include <QDialog>
#include <QDialogButtonBox>
#include <QDir>
#include <QEasingCurve>
#include <QDirIterator>
#include <QEvent>
#include <QFile>
#include <QFileDialog>
#include <QFileInfo>
#include <QFontMetrics>
#include <QFormLayout>
#include <QFrame>
#include <QGridLayout>
#include <QHBoxLayout>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QIcon>
#include <QLabel>
#include <QLineEdit>
#include <QListView>
#include <QListWidget>
#include <QMessageBox>
#include <QMouseEvent>
#include <QProgressBar>
#include <QPushButton>
#include <QSaveFile>
#include <QSettings>
#include <QStackedWidget>
#include <QStandardPaths>
#include <QTextBrowser>
#include <QTimer>
#include <QToolButton>
#include <QVBoxLayout>
#include <QProcess>
#include <QVariant>
#include <QUrl>

#include <algorithm>
#include <filesystem>
#include <functional>
#include <utility>

#ifndef FUNKFORGE_VERSION
#define FUNKFORGE_VERSION "2.2.0"
#endif

namespace FunkForge {
namespace {

QString humanSize(qint64 bytes) {
    if (bytes < 0) return QStringLiteral("Unknown size");
    if (bytes < 1024) return QStringLiteral("%1 B").arg(bytes);
    const QStringList units{QStringLiteral("KB"), QStringLiteral("MB"), QStringLiteral("GB"), QStringLiteral("TB")};
    double value = static_cast<double>(bytes);
    int unit = -1;
    do {
        value /= 1024.0;
        ++unit;
    } while (value >= 1024.0 && unit + 1 < units.size());
    return QStringLiteral("%1 %2").arg(QString::number(value, 'f', value >= 10.0 ? 0 : 1), units.at(unit));
}

QLabel* makeLabel(const QString& text, const QString& objectName = {}) {
    auto* label = new QLabel(text);
    label->setTextFormat(Qt::PlainText);
    if (!objectName.isEmpty()) label->setObjectName(objectName);
    return label;
}

QFrame* statChip(const QString& icon, const QString& label, const QString& value, QWidget* parent) {
    auto* chip = new QFrame(parent);
    chip->setObjectName(QStringLiteral("statChip"));
    auto* layout = new QVBoxLayout(chip);
    layout->setContentsMargins(12, 10, 12, 10);
    layout->setSpacing(3);
    auto* top = new QHBoxLayout;
    top->setSpacing(7);
    auto* iconLabel = makeLabel(icon);
    iconLabel->setObjectName(QStringLiteral("statIcon"));
    auto* valueLabel = makeLabel(value, QStringLiteral("statValue"));
    valueLabel->setTextInteractionFlags(Qt::TextSelectableByMouse);
    top->addWidget(iconLabel);
    top->addWidget(valueLabel, 1);
    layout->addLayout(top);
    auto* caption = makeLabel(label, QStringLiteral("statCaption"));
    layout->addWidget(caption);
    return chip;
}

void clearLayout(QLayout* layout) {
    if (!layout) return;
    while (QLayoutItem* item = layout->takeAt(0)) {
        if (QWidget* widget = item->widget()) delete widget;
        if (QLayout* childLayout = item->layout()) clearLayout(childLayout);
        delete item;
    }
}

class CardPreview final : public QLabel {
public:
    explicit CardPreview(QWidget* parent = nullptr) : QLabel(parent) {}

    void setCover(const QPixmap& pixmap) {
        source_ = pixmap;
        rescale();
    }

protected:
    void resizeEvent(QResizeEvent* event) override {
        QLabel::resizeEvent(event);
        rescale();
    }

private:
    void rescale() {
        if (source_.isNull() || width() <= 0 || height() <= 0) return;
        QLabel::setPixmap(source_.scaled(size(), Qt::KeepAspectRatioByExpanding, Qt::SmoothTransformation));
    }

    QPixmap source_;
};

class ClickableCard final : public QFrame {
public:
    explicit ClickableCard(QWidget* parent = nullptr) : QFrame(parent) {
        setObjectName(QStringLiteral("modCard"));
        setCursor(Qt::PointingHandCursor);
        setFrameShape(QFrame::NoFrame);
    }

    std::function<void()> activated;

    void enableChildClicks() {
        const auto children = findChildren<QWidget*>();
        for (QWidget* child : children) child->installEventFilter(this);
    }

protected:
    bool eventFilter(QObject* watched, QEvent* event) override {
        Q_UNUSED(watched);
        if (event->type() == QEvent::MouseButtonRelease) {
            auto* mouse = static_cast<QMouseEvent*>(event);
            if (mouse->button() == Qt::LeftButton && activated) {
                activated();
                return true;
            }
        }
        return false;
    }

    void mouseReleaseEvent(QMouseEvent* event) override {
        if (event->button() == Qt::LeftButton && activated) activated();
        QFrame::mouseReleaseEvent(event);
    }
};

class ButtonMotionFilter final : public QObject {
public:
    explicit ButtonMotionFilter(std::function<bool()> enabled, QObject* parent = nullptr)
        : QObject(parent), enabled_(std::move(enabled)) {}

protected:
    bool eventFilter(QObject* watched, QEvent* event) override {
        auto* button = qobject_cast<QAbstractButton*>(watched);
        if (!button) return QObject::eventFilter(watched, event);

        bool pressed = false;
        bool isButtonEvent = false;
        if (event->type() == QEvent::MouseButtonPress || event->type() == QEvent::MouseButtonRelease) {
            const auto* mouse = static_cast<QMouseEvent*>(event);
            if (mouse->button() != Qt::LeftButton) return QObject::eventFilter(watched, event);
            pressed = event->type() == QEvent::MouseButtonPress;
            isButtonEvent = true;
        } else if (event->type() == QEvent::KeyPress || event->type() == QEvent::KeyRelease) {
            const auto* key = static_cast<QKeyEvent*>(event);
            if (key->key() != Qt::Key_Space && key->key() != Qt::Key_Return && key->key() != Qt::Key_Enter) {
                return QObject::eventFilter(watched, event);
            }
            pressed = event->type() == QEvent::KeyPress;
            isButtonEvent = true;
        }
        if (!isButtonEvent) return QObject::eventFilter(watched, event);

        auto* opacity = qobject_cast<QGraphicsOpacityEffect*>(button->graphicsEffect());
        if (!enabled_() || !button->isEnabled()) {
            if (opacity && opacity->objectName() == QStringLiteral("buttonPressOpacity")) {
                button->setGraphicsEffect(nullptr);
            }
            return QObject::eventFilter(watched, event);
        }
        if (button->graphicsEffect() && !opacity) return QObject::eventFilter(watched, event);
        if (!opacity) {
            opacity = new QGraphicsOpacityEffect(button);
            opacity->setObjectName(QStringLiteral("buttonPressOpacity"));
            opacity->setOpacity(1.0);
            button->setGraphicsEffect(opacity);
        }

        if (auto* previous = button->findChild<QPropertyAnimation*>(QStringLiteral("buttonMotionAnimation"))) {
            previous->stop();
            previous->deleteLater();
        }
        auto* animation = new QPropertyAnimation(opacity, "opacity", button);
        animation->setObjectName(QStringLiteral("buttonMotionAnimation"));
        animation->setDuration(pressed ? 85 : 120);
        animation->setStartValue(opacity->opacity());
        animation->setEndValue(pressed ? 0.78 : 1.0);
        animation->setEasingCurve(QEasingCurve::OutCubic);
        QObject::connect(animation, &QPropertyAnimation::finished, button,
                         [button, opacity, animation, pressed] {
            if (!pressed && button->graphicsEffect() == opacity
                && opacity->objectName() == QStringLiteral("buttonPressOpacity")) {
                button->setGraphicsEffect(nullptr);
            }
            animation->deleteLater();
        });
        animation->start();
        return QObject::eventFilter(watched, event);
    }

private:
    std::function<bool()> enabled_;
};

QString releaseUrlFromMeta(const QJsonObject& metadata) {
    QString url = metadata.value(QStringLiteral("sourceUrl")).toString();
    if (url.startsWith(QStringLiteral("https://gamebanana.com/"))) return url;
    const QString id = metadata.value(QStringLiteral("sourceId")).toVariant().toString();
    if (id.isEmpty()) return {};
    return QStringLiteral("https://gamebanana.com/mods/%1").arg(id);
}

bool isLaunchableGamePath(const QString& path) {
    if (path.isEmpty()) return false;
    const QFileInfo info(path);
    if (!info.exists()) return false;
#if defined(Q_OS_MACOS) || defined(Q_OS_MAC)
    if (info.isDir() && info.suffix().compare(QStringLiteral("app"), Qt::CaseInsensitive) == 0) return true;
#endif
    return info.isFile();
}

QStringList findLocalFiles(const QString& root, const QStringList& extensions, int maxDepth = 6) {
    QStringList found;
    const QString canonicalRoot = QFileInfo(root).canonicalFilePath();
    if (canonicalRoot.isEmpty()) return found;
    QDirIterator iterator(root, QDir::Files | QDir::Dirs | QDir::NoDotAndDotDot | QDir::NoSymLinks,
                          QDirIterator::Subdirectories);
    while (iterator.hasNext()) {
        const QString path = iterator.next();
        const QFileInfo info = iterator.fileInfo();
        const QString relative = QDir(root).relativeFilePath(path);
        if (relative.count('/') > maxDepth || relative.count('\\') > maxDepth) continue;
        const QString suffix = info.suffix().toLower();
#if defined(Q_OS_MACOS) || defined(Q_OS_MAC)
        const bool appBundle = info.isDir() && suffix == QStringLiteral("app");
#else
        const bool appBundle = false;
#endif
        bool matches = appBundle || (!info.isDir() && extensions.contains(suffix));
#ifdef Q_OS_UNIX
        if (!info.isDir() && extensions.contains(QStringLiteral("*")) && info.isExecutable()) matches = true;
#endif
        if (!matches) continue;
        const QString canonicalFile = info.canonicalFilePath();
        if (canonicalFile.isEmpty() || !canonicalFile.startsWith(canonicalRoot + QDir::separator())) continue;
        found.push_back(canonicalFile);
    }
    std::sort(found.begin(), found.end(), [](const QString& a, const QString& b) {
        return a.compare(b, Qt::CaseInsensitive) < 0;
    });
    return found;
}

QWidget* createStatsWidget(const ModInfo& item, QWidget* parent = nullptr) {
    auto* container = new QWidget(parent);
    auto* grid = new QGridLayout(container);
    grid->setContentsMargins(0, 0, 0, 0);
    grid->setHorizontalSpacing(8);
    grid->setVerticalSpacing(8);
    QVector<ModMetric> metrics;
    if (item.local) {
        metrics.push_back({QStringLiteral("●"), QStringLiteral("Library"), QStringLiteral("Installed locally")});
        metrics.push_back({QStringLiteral("▦"), QStringLiteral("Installed"), item.added ? formatGameBananaDate(*item.added) : QStringLiteral("Date unavailable")});
        metrics.push_back({QStringLiteral("📦"), QStringLiteral("Folder size"), humanSize(item.installedBytes)});
        const QString downloadName = item.raw.value(QStringLiteral("downloadName")).toString();
        if (!downloadName.isEmpty()) {
            metrics.push_back({QStringLiteral("⇩"), QStringLiteral("Original file"), downloadName});
        }
    } else {
        metrics.push_back({QStringLiteral("👤"), QStringLiteral("Author"), item.author.isEmpty() ? QStringLiteral("Unknown") : item.author});
        metrics += item.metrics;
    }
    for (qsizetype i = 0; i < metrics.size(); ++i) {
        const ModMetric& metric = metrics.at(i);
        grid->addWidget(statChip(metric.icon, metric.label, metric.value, container),
                        static_cast<int>(i / 3), static_cast<int>(i % 3));
    }
    return container;
}

QJsonObject readJsonObject(const QString& path) {
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) return {};
    QJsonParseError error;
    const QJsonDocument document = QJsonDocument::fromJson(file.readAll(), &error);
    return error.error == QJsonParseError::NoError ? document.object() : QJsonObject{};
}

} // namespace

MainWindow::MainWindow(QWidget* parent) : QMainWindow(parent), client_(new GameBananaClient(this)) {
    QCoreApplication::setOrganizationName(QStringLiteral("Makerxm800"));
    QCoreApplication::setApplicationName(QStringLiteral("FunkForge"));
    QSettings settings;
    modsFolder_ = settings.value(QStringLiteral("modsFolder"), QDir::home().filePath(QStringLiteral("FunkForgeMods"))).toString();
    gameExe_ = settings.value(QStringLiteral("gameExe")).toString();
    gridView_ = settings.value(QStringLiteral("gridView"), true).toBool();
    animationsEnabled_ = settings.value(QStringLiteral("animationsEnabled"), true).toBool();

    setWindowTitle(QStringLiteral("FunkForge (Beta)"));
    setWindowIcon(QIcon(QStringLiteral(":/icons/funkforge.png")));
    setMinimumSize(920, 620);
    resize(1360, 900);
    buildUi();
    qApp->installEventFilter(new ButtonMotionFilter([this] { return animationsEnabled_; }, this));
    loadInstalled();

    connect(client_, &GameBananaClient::browseFinished, this,
            [this](quint64 requestId, const QJsonArray& records, bool more, const QString& error) {
        if (requestId != activeListRequest_ || page_ != QStringLiteral("discover") || !query_.isEmpty()) return;
        appendRemoteRecords(records, more, error, pageNumber_ > 1);
    });
    connect(client_, &GameBananaClient::searchFinished, this,
            [this](quint64 requestId, const QJsonArray& records, bool more, const QString& error) {
        if (requestId != activeListRequest_ || page_ != QStringLiteral("discover") || query_.isEmpty()) return;
        appendRemoteRecords(records, more, error, pageNumber_ > 1);
    });
    connect(client_, &GameBananaClient::imageLoaded, this,
            [this](const QString& url, const QByteArray& bytes, const QString& error) {
        if (!error.isEmpty() || bytes.isEmpty()) return;
        QPixmap pixmap;
        if (!pixmap.loadFromData(bytes)) return;
        imageCache_.insert(url, pixmap);
        applyImage(url, pixmap);
    });
    connect(client_, &GameBananaClient::installProgress, this, [this](qint64 received, qint64 total) {
        const QString downloaded = humanSize(received);
        updateConnection(total > 0
            ? QStringLiteral("Downloading mod · %1 / %2").arg(downloaded, humanSize(total))
            : QStringLiteral("Downloading mod · %1").arg(downloaded));
    });
    connect(client_, &GameBananaClient::installFinished, this, [this](const InstallOutcome& outcome) {
        if (outcome.ok) {
            recordHistory(QStringLiteral("install"), outcome.name,
                          QStringLiteral("Installed %1 (%2)").arg(outcome.downloadName, humanSize(outcome.downloadSize)));
            updateConnection(QStringLiteral("Installed %1").arg(outcome.name));
            loadInstalled();
        } else {
            updateConnection(outcome.error, true);
        }
    });

    setPage(QStringLiteral("discover"));
}

QString MainWindow::applicationVersion() const { return QStringLiteral(FUNKFORGE_VERSION); }

void MainWindow::buildUi() {
    setStyleSheet(R"QSS(
        QMainWindow { background: #0c0e14; }
        QWidget { color: #eef0f8; font-family: "Segoe UI", "Inter", sans-serif; font-size: 13px; }
        QWidget#root { background: #0c0e14; }
        QFrame#sidebar { background: #11141d; border-right: 1px solid #242837; }
        QLabel#brand { font-size: 21px; font-weight: 800; letter-spacing: -0.4px; color: #f4f3ff; }
        QLabel#betaPill { color: #c3b8ff; background: #292442; border: 1px solid #3b345f; border-radius: 7px; padding: 3px 7px; font-size: 10px; font-weight: 800; }
        QLabel#sidebarCaption, QLabel#pageSubtitle, QLabel#statCaption { color: #858ba0; }
        QPushButton#navButton { background: transparent; color: #9ba2b5; border: 0; border-radius: 10px; text-align: left; padding: 11px 13px; font-size: 14px; font-weight: 600; }
        QPushButton#navButton:hover { background: #1b1f2b; color: #f0effa; }
        QPushButton#navButton:checked { background: #25213d; color: #e5ddff; }
        QPushButton#launchButton { background: #292442; color: #e5ddff; border: 1px solid #3b345f; border-radius: 10px; text-align: left; padding: 10px 12px; font-weight: 700; }
        QPushButton#launchButton:hover { background: #352d58; border-color: #594a86; }
        QPushButton#smallButton, QToolButton#settingsButton { background: #1b1f2a; color: #c8cbd7; border: 1px solid #2b3040; border-radius: 9px; padding: 7px 11px; }
        QPushButton#smallButton:hover, QToolButton#settingsButton:hover { background: #282d3c; color: #fff; border-color: #484062; }
        QToolButton#settingsButton { padding: 0; font-size: 18px; font-weight: 600; }
        QFrame#viewToggle { background: #141823; border: 1px solid #2a3040; border-radius: 10px; }
        QToolButton#viewModeButton { background: transparent; color: #9299ac; border: 0; border-radius: 8px; padding: 7px 9px; font-size: 11px; font-weight: 650; }
        QToolButton#viewModeButton:hover { background: #202432; color: #f0effa; }
        QToolButton#viewModeButton:checked { background: #292442; color: #e5ddff; }
        QToolButton#viewModeButton:checked:hover { background: #352d58; }
        QPushButton#primaryButton { background: #7658f6; color: white; border: 0; border-radius: 9px; padding: 10px 16px; font-weight: 700; }
        QPushButton#primaryButton:hover { background: #896eff; }
        QPushButton#primaryButton:disabled { background: #3b3d4d; color: #9296a8; }
        QPushButton#quietButton { background: transparent; color: #c2c6d4; border: 1px solid #333849; border-radius: 9px; padding: 9px 14px; }
        QPushButton#quietButton:hover { background: #1c202b; }
        QLineEdit, QComboBox { background: #141823; color: #eff0f5; border: 1px solid #2a3040; border-radius: 10px; padding: 10px 12px; selection-background-color: #7658f6; }
        QLineEdit:focus, QComboBox:focus { border-color: #7658f6; }
        QComboBox::drop-down { border: 0; width: 26px; }
        QComboBox QAbstractItemView { background: #171b26; border: 1px solid #333849; selection-background-color: #373052; }
        QCheckBox { color: #e4e6ef; spacing: 9px; }
        QCheckBox::indicator { width: 17px; height: 17px; border: 1px solid #41485b; border-radius: 5px; background: #171b26; }
        QCheckBox::indicator:hover { border-color: #7658f6; }
        QCheckBox::indicator:checked { background: #7658f6; border-color: #7658f6; }
        QFrame#folderCard { background: #171b25; border: 1px solid #292f3e; border-radius: 12px; }
        QFrame#modCard { background: #131722; border: 1px solid #252b39; border-radius: 14px; }
        QFrame#modCard:hover { background: #181d2a; border-color: #4a426a; }
        QFrame#settingsCard { background: #141823; border: 1px solid #292f3e; border-radius: 12px; }
        QLabel#settingsSectionTitle { color: #f0f1f7; font-size: 14px; font-weight: 750; }
        QLabel#settingsHelper { color: #8f96a9; font-size: 11px; }
        QLabel#cardTitle { font-size: 15px; font-weight: 700; color: #f0f1f7; }
        QLabel#cardStats { color: #afb4c4; font-size: 12px; }
        QLabel#badge { background: #25283a; color: #c6c9d8; border-radius: 6px; padding: 4px 7px; font-size: 10px; font-weight: 700; }
        QLabel#preview { background: #202433; border-radius: 9px; color: #989fb2; font-weight: 800; }
        QFrame#statChip { background: #171b26; border: 1px solid #292f3e; border-radius: 10px; }
        QStackedWidget { background: transparent; border: 0; }
        QScrollArea#settingsScroll { background: transparent; border: 0; }
        QWidget#settingsContent { background: transparent; }
        QLabel#statIcon { color: #b9a9ff; font-size: 15px; }
        QLabel#statValue { color: #eef0f7; font-size: 13px; font-weight: 700; }
        QLabel#statCaption { color: #8c92a5; font-size: 11px; }
        QListWidget { background: transparent; border: 0; outline: 0; }
        QListWidget::item { border: 0; }
        QScrollBar:vertical { background: transparent; width: 10px; margin: 2px; }
        QScrollBar::handle:vertical { background: #343a4b; border-radius: 5px; min-height: 30px; }
        QScrollBar::handle:vertical:hover { background: #50566a; }
        QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical { height: 0; }
        QTextBrowser { background: #121620; border: 1px solid #292f3e; border-radius: 10px; padding: 8px; color: #d4d7e2; }
        QProgressBar { background: #212637; border: 0; border-radius: 5px; text-align: center; color: #f5f3ff; height: 10px; }
        QProgressBar::chunk { background: #7658f6; border-radius: 5px; }
        QDialog { background: #11141d; }
        QDialogButtonBox QPushButton { background: #1b1f2a; color: #e5e7ee; border: 1px solid #333849; border-radius: 8px; padding: 8px 14px; }
        QDialogButtonBox QPushButton:hover { background: #292e3c; }
        QToolTip { background: #202432; color: #eff0f8; border: 1px solid #3b4052; padding: 5px; }
    )QSS");

    auto* root = new QWidget(this);
    root->setObjectName(QStringLiteral("root"));
    auto* rootLayout = new QHBoxLayout(root);
    rootLayout->setContentsMargins(0, 0, 0, 0);
    rootLayout->setSpacing(0);

    auto* sidebar = new QFrame(root);
    sidebar->setObjectName(QStringLiteral("sidebar"));
    sidebar->setFixedWidth(236);
    auto* sideLayout = new QVBoxLayout(sidebar);
    sideLayout->setContentsMargins(18, 22, 18, 16);
    sideLayout->setSpacing(14);

    auto* brandRow = new QHBoxLayout;
    auto* brandIcon = makeLabel(QString());
    brandIcon->setObjectName(QStringLiteral("brandIcon"));
    brandIcon->setFixedSize(30, 30);
    brandIcon->setPixmap(QPixmap(QStringLiteral(":/icons/funkforge.png"))
                             .scaled(30, 30, Qt::KeepAspectRatio, Qt::SmoothTransformation));
    auto* brand = makeLabel(QStringLiteral("FunkForge"), QStringLiteral("brand"));
    auto* beta = makeLabel(QStringLiteral("BETA"), QStringLiteral("betaPill"));
    brandRow->addWidget(brandIcon);
    brandRow->addSpacing(2);
    brandRow->addWidget(brand);
    brandRow->addWidget(beta, 0, Qt::AlignVCenter);
    brandRow->addStretch();
    sideLayout->addLayout(brandRow);
    sideLayout->addSpacing(10);

    auto* navGroup = new QButtonGroup(this);
    navGroup->setExclusive(true);
    const auto addNavButton = [this, sideLayout, navGroup](const QString& text, int id) {
        auto* button = new QPushButton(text);
        button->setObjectName(QStringLiteral("navButton"));
        button->setCheckable(true);
        navGroup->addButton(button, id);
        sideLayout->addWidget(button);
        if (id == 0) button->setChecked(true);
        return button;
    };
    addNavButton(QStringLiteral("⌕   Discover"), 0);
    installedButton_ = addNavButton(QStringLiteral("▣   Installed · 0"), 1);
    addNavButton(QStringLiteral("◷   Activity"), 2);
    connect(navGroup, &QButtonGroup::idClicked, this, [this](int id) {
        setPage(id == 1 ? QStringLiteral("installed") : id == 2 ? QStringLiteral("history") : QStringLiteral("discover"));
    });
    launchGameButton_ = new QPushButton;
    launchGameButton_->setObjectName(QStringLiteral("launchButton"));
    launchGameButton_->setMinimumHeight(40);
    launchGameButton_->setAccessibleName(QStringLiteral("Launch Friday Night Funkin' or set its path"));
    sideLayout->addWidget(launchGameButton_);
    connect(launchGameButton_, &QPushButton::clicked, this, [this] { launchGame(); });
    updateGameLaunchButton();

    sideLayout->addStretch(1);
    auto* folderCard = new QFrame(sidebar);
    folderCard->setObjectName(QStringLiteral("folderCard"));
    auto* folderLayout = new QVBoxLayout(folderCard);
    folderLayout->setContentsMargins(12, 11, 12, 11);
    folderLayout->setSpacing(8);
    auto* folderTitle = makeLabel(QStringLiteral("📁  MODS FOLDER"));
    folderTitle->setStyleSheet(QStringLiteral("font-size:10px;font-weight:800;letter-spacing:0.7px;color:#9ca3b8;"));
    folderLayout->addWidget(folderTitle);
    folderLabel_ = makeLabel(QString());
    folderLabel_->setStyleSheet(QStringLiteral("font-size:11px;color:#d0d3de;"));
    folderLabel_->setWordWrap(true);
    folderLabel_->setToolTip(modsFolder_);
    folderLayout->addWidget(folderLabel_);
    auto* changeFolder = new QPushButton(QStringLiteral("Change folder"));
    changeFolder->setObjectName(QStringLiteral("smallButton"));
    folderLayout->addWidget(changeFolder);
    connect(changeFolder, &QPushButton::clicked, this, [this] { chooseModsFolder(); });
    sideLayout->addWidget(folderCard);

    connectionLabel_ = makeLabel(QStringLiteral("●  Connecting to GameBanana…"));
    connectionLabel_->setStyleSheet(QStringLiteral("color:#9299ac;font-size:11px;"));
    connectionLabel_->setWordWrap(true);
    sideLayout->addWidget(connectionLabel_);
    auto* version = makeLabel(QStringLiteral("v%1").arg(applicationVersion()));
    version->setStyleSheet(QStringLiteral("color:#656c7f;font-size:11px;"));
    sideLayout->addWidget(version);
    rootLayout->addWidget(sidebar);

    auto* main = new QWidget(root);
    auto* mainLayout = new QVBoxLayout(main);
    mainLayout->setContentsMargins(30, 22, 30, 24);
    mainLayout->setSpacing(18);

    auto* toolbar = new QHBoxLayout;
    toolbar->setSpacing(10);
    searchEdit_ = new QLineEdit;
    searchEdit_->setPlaceholderText(QStringLiteral("Search mods, tools, sounds…"));
    searchEdit_->setClearButtonEnabled(true);
    searchEdit_->setMinimumWidth(240);
    searchEdit_->setMaximumWidth(590);
    toolbar->addWidget(searchEdit_, 1);
    sortCombo_ = new QComboBox;
    sortCombo_->addItem(QStringLiteral("Most downloaded"), QStringLiteral("downloads"));
    sortCombo_->addItem(QStringLiteral("Most liked"), QStringLiteral("likes"));
    sortCombo_->addItem(QStringLiteral("Newest"), QStringLiteral("new"));
    sortCombo_->addItem(QStringLiteral("Recently updated"), QStringLiteral("updated"));
    sortCombo_->addItem(QStringLiteral("A → Z"), QStringLiteral("name"));
    sortCombo_->setMinimumWidth(160);
    toolbar->addWidget(sortCombo_);

    viewToggle_ = new QFrame;
    viewToggle_->setObjectName(QStringLiteral("viewToggle"));
    auto* viewLayout = new QHBoxLayout(viewToggle_);
    viewLayout->setContentsMargins(3, 3, 3, 3);
    viewLayout->setSpacing(2);
    auto* viewGroup = new QButtonGroup(viewToggle_);
    viewGroup->setExclusive(true);
    gridViewButton_ = new QToolButton(viewToggle_);
    gridViewButton_->setObjectName(QStringLiteral("viewModeButton"));
    gridViewButton_->setText(QStringLiteral("▦  Grid"));
    gridViewButton_->setCheckable(true);
    gridViewButton_->setChecked(gridView_);
    gridViewButton_->setToolTip(QStringLiteral("Show mods as a responsive card grid"));
    gridViewButton_->setAccessibleName(QStringLiteral("Grid view"));
    viewGroup->addButton(gridViewButton_, 0);
    viewLayout->addWidget(gridViewButton_);
    listViewButton_ = new QToolButton(viewToggle_);
    listViewButton_->setObjectName(QStringLiteral("viewModeButton"));
    listViewButton_->setText(QStringLiteral("☰  List"));
    listViewButton_->setCheckable(true);
    listViewButton_->setChecked(!gridView_);
    listViewButton_->setToolTip(QStringLiteral("Show mods in a compact list"));
    listViewButton_->setAccessibleName(QStringLiteral("List view"));
    viewGroup->addButton(listViewButton_, 1);
    viewLayout->addWidget(listViewButton_);
    toolbar->addWidget(viewToggle_);
    connect(viewGroup, &QButtonGroup::idClicked, this, [this](int id) { setGridView(id == 0); });

    auto* settingsButton = new QToolButton;
    settingsButton->setObjectName(QStringLiteral("settingsButton"));
    settingsButton->setText(QStringLiteral("⚙"));
    settingsButton->setFixedSize(38, 38);
    settingsButton->setToolTip(QStringLiteral("Settings"));
    settingsButton->setAccessibleName(QStringLiteral("Open settings"));
    toolbar->addWidget(settingsButton);
    mainLayout->addLayout(toolbar);
    connect(settingsButton, &QToolButton::clicked, this, [this] { openSettings(); });

    auto* pageHeading = new QVBoxLayout;
    pageHeading->setSpacing(4);
    pageTitle_ = makeLabel(QStringLiteral("Discover Friday Night Funkin’ mods"));
    pageTitle_->setStyleSheet(QStringLiteral("font-size:25px;font-weight:800;letter-spacing:-0.5px;"));
    pageSubtitle_ = makeLabel(QStringLiteral("Find community content, review real GameBanana stats, and install the file you choose."), QStringLiteral("pageSubtitle"));
    pageHeading->addWidget(pageTitle_);
    pageHeading->addWidget(pageSubtitle_);
    mainLayout->addLayout(pageHeading);

    pages_ = new QStackedWidget(main);
    pagesOpacity_ = new QGraphicsOpacityEffect(pages_);
    pagesOpacity_->setOpacity(1.0);
    pages_->setGraphicsEffect(pagesOpacity_);
    pageTransition_ = new QPropertyAnimation(pagesOpacity_, "opacity", this);
    auto* discoverPage = new QWidget;
    auto* discoverLayout = new QVBoxLayout(discoverPage);
    discoverLayout->setContentsMargins(0, 0, 0, 0);
    discoverLayout->setSpacing(10);
    resultsLabel_ = makeLabel(QStringLiteral("Loading…"));
    resultsLabel_->setStyleSheet(QStringLiteral("color:#9198ab;font-size:12px;"));
    discoverLayout->addWidget(resultsLabel_);
    discoverList_ = new QListWidget;
    configureModList(discoverList_);
    discoverList_->setSelectionMode(QAbstractItemView::NoSelection);
    discoverList_->setVerticalScrollMode(QAbstractItemView::ScrollPerPixel);
    discoverLayout->addWidget(discoverList_, 1);
    discoverEmpty_ = makeLabel(QStringLiteral("No mods found. Try a different search."));
    discoverEmpty_->setAlignment(Qt::AlignCenter);
    discoverEmpty_->setStyleSheet(QStringLiteral("color:#8f96a9;font-size:14px;padding:40px;"));
    discoverEmpty_->hide();
    discoverLayout->addWidget(discoverEmpty_);
    loadMoreButton_ = new QPushButton(QStringLiteral("Load more"));
    loadMoreButton_->setObjectName(QStringLiteral("quietButton"));
    loadMoreButton_->setVisible(false);
    discoverLayout->addWidget(loadMoreButton_, 0, Qt::AlignHCenter);
    connect(loadMoreButton_, &QPushButton::clicked, this, [this] {
        if (!moreResults_) return;
        ++pageNumber_;
        loadDiscover(false);
    });
    pages_->addWidget(discoverPage);

    auto* installedPage = new QWidget;
    auto* installedLayout = new QVBoxLayout(installedPage);
    installedLayout->setContentsMargins(0, 0, 0, 0);
    installedList_ = new QListWidget;
    configureModList(installedList_);
    installedList_->setSelectionMode(QAbstractItemView::NoSelection);
    installedList_->setVerticalScrollMode(QAbstractItemView::ScrollPerPixel);
    installedEmpty_ = makeLabel(QStringLiteral("Your library is empty. Browse Discover to find a mod."));
    installedEmpty_->setAlignment(Qt::AlignCenter);
    installedEmpty_->setStyleSheet(QStringLiteral("color:#8f96a9;font-size:14px;padding:40px;"));
    installedLayout->addWidget(installedList_, 1);
    installedLayout->addWidget(installedEmpty_);
    pages_->addWidget(installedPage);

    auto* historyPage = new QWidget;
    auto* historyLayout = new QVBoxLayout(historyPage);
    historyLayout->setContentsMargins(0, 0, 0, 0);
    historyLayout->setSpacing(10);
    auto* historyHeader = new QHBoxLayout;
    historyHeader->addWidget(makeLabel(QStringLiteral("Recent activity")));
    historyHeader->addStretch();
    auto* clearHistory = new QPushButton(QStringLiteral("Clear history"));
    clearHistory->setObjectName(QStringLiteral("smallButton"));
    historyHeader->addWidget(clearHistory);
    historyLayout->addLayout(historyHeader);
    historyList_ = new QListWidget;
    historyList_->setSpacing(8);
    historyList_->setSelectionMode(QAbstractItemView::NoSelection);
    historyList_->setVerticalScrollMode(QAbstractItemView::ScrollPerPixel);
    historyEmpty_ = makeLabel(QStringLiteral("Nothing here yet. Installs and library actions will show up here."));
    historyEmpty_->setAlignment(Qt::AlignCenter);
    historyEmpty_->setStyleSheet(QStringLiteral("color:#8f96a9;font-size:14px;padding:40px;"));
    historyLayout->addWidget(historyList_, 1);
    historyLayout->addWidget(historyEmpty_);
    pages_->addWidget(historyPage);
    connect(clearHistory, &QPushButton::clicked, this, [this] {
        if (QMessageBox::question(this, QStringLiteral("Clear activity"), QStringLiteral("Remove all activity history? This cannot be undone.")) != QMessageBox::Yes) return;
        QSaveFile file(historyFile());
        if (file.open(QIODevice::WriteOnly) && file.write("[]") == 2 && file.commit()) loadHistory();
    });

    mainLayout->addWidget(pages_, 1);
    rootLayout->addWidget(main, 1);
    setCentralWidget(root);

    searchTimer_ = new QTimer(this);
    searchTimer_->setSingleShot(true);
    searchTimer_->setInterval(380);
    connect(searchTimer_, &QTimer::timeout, this, [this] {
        query_ = searchEdit_->text().trimmed();
        if (page_ == QStringLiteral("discover")) loadDiscover(true);
        else if (page_ == QStringLiteral("installed")) loadInstalled();
    });
    connect(searchEdit_, &QLineEdit::textEdited, this, [this] { searchTimer_->start(); });
    connect(searchEdit_, &QLineEdit::returnPressed, this, [this] {
        searchTimer_->stop();
        query_ = searchEdit_->text().trimmed();
        if (page_ == QStringLiteral("discover")) loadDiscover(true);
        else if (page_ == QStringLiteral("installed")) loadInstalled();
    });
    connect(sortCombo_, qOverload<int>(&QComboBox::currentIndexChanged), this, [this] {
        sort_ = sortCombo_->currentData().toString();
        if (page_ == QStringLiteral("discover")) loadDiscover(true);
    });
    updateFolderLabel();
}

void MainWindow::configureModList(QListWidget* list) {
    if (!list) return;
    list->setViewMode(gridView_ ? QListView::IconMode : QListView::ListMode);
    list->setFlow(gridView_ ? QListView::LeftToRight : QListView::TopToBottom);
    list->setWrapping(gridView_);
    list->setResizeMode(QListView::Adjust);
    list->setMovement(QListView::Static);
    list->setUniformItemSizes(true);
    list->setWordWrap(gridView_);
    list->setSpacing(gridView_ ? 10 : 9);
    list->setGridSize(gridView_ ? QSize(320, 310) : QSize());
}

void MainWindow::rebuildModList(QListWidget* list) {
    if (!list) return;
    const int scrollPosition = list->verticalScrollBar()->value();
    QVector<ModInfo> models;
    models.reserve(list->count());
    for (int index = 0; index < list->count(); ++index) {
        models.push_back(list->item(index)->data(Qt::UserRole).value<ModInfo>());
    }
    list->clear();
    configureModList(list);
    for (const ModInfo& model : models) addCard(list, model);
    list->verticalScrollBar()->setValue(scrollPosition);
}

void MainWindow::setGridView(bool grid, bool persist) {
    const bool changed = gridView_ != grid;
    gridView_ = grid;
    if (gridViewButton_) gridViewButton_->setChecked(gridView_);
    if (listViewButton_) listViewButton_->setChecked(!gridView_);
    if (persist) {
        QSettings settings;
        settings.setValue(QStringLiteral("gridView"), gridView_);
    }
    if (!changed) return;

    rebuildModList(discoverList_);
    rebuildModList(installedList_);
    if (page_ == QStringLiteral("discover") || page_ == QStringLiteral("installed")) animatePageTransition();
}

void MainWindow::animatePageTransition() {
    if (!pagesOpacity_ || !pageTransition_) return;
    pageTransition_->stop();
    if (!animationsEnabled_) {
        pagesOpacity_->setOpacity(1.0);
        return;
    }
    pagesOpacity_->setOpacity(0.62);
    pageTransition_->setDuration(220);
    pageTransition_->setStartValue(0.62);
    pageTransition_->setEndValue(1.0);
    pageTransition_->setEasingCurve(QEasingCurve::OutCubic);
    pageTransition_->start();
}

void MainWindow::updateGameLaunchButton() {
    if (!launchGameButton_) return;
    if (isLaunchableGamePath(gameExe_)) {
        launchGameButton_->setText(QStringLiteral("▶  Launch game"));
        launchGameButton_->setToolTip(gameExe_);
    } else {
        launchGameButton_->setText(QStringLiteral("＋  Set up launch"));
        launchGameButton_->setToolTip(QStringLiteral("Choose the optional game executable in Settings."));
    }
}

void MainWindow::launchGame() {
    if (!isLaunchableGamePath(gameExe_)) {
        openSettings();
        return;
    }

    QString program = gameExe_;
    QStringList arguments;
#if defined(Q_OS_MACOS) || defined(Q_OS_MAC)
    if (QFileInfo(gameExe_).isDir()) {
        program = QStringLiteral("/usr/bin/open");
        arguments.push_back(gameExe_);
    }
#endif
    if (!QProcess::startDetached(program, arguments, QFileInfo(gameExe_).absolutePath())) {
        QMessageBox::warning(this, QStringLiteral("Couldn’t launch the game"),
                             QStringLiteral("Check that the game path is correct and that the executable can be started."));
        return;
    }
    recordHistory(QStringLiteral("launch"), QStringLiteral("Friday Night Funkin’"), gameExe_);
    updateConnection(QStringLiteral("Launched Friday Night Funkin’"));
}

void MainWindow::setPage(const QString& page) {
    page_ = page;
    if (page == QStringLiteral("history")) {
        pages_->setCurrentIndex(2);
        pageTitle_->setText(QStringLiteral("Activity"));
        pageSubtitle_->setText(QStringLiteral("Your local installs and library changes, newest first."));
        searchEdit_->hide();
        sortCombo_->hide();
        viewToggle_->hide();
        loadMoreButton_->hide();
        loadHistory();
    } else if (page == QStringLiteral("installed")) {
        pages_->setCurrentIndex(1);
        pageTitle_->setText(QStringLiteral("Your library"));
        pageSubtitle_->setText(QStringLiteral("Installed content in your selected Mods folder."));
        searchEdit_->show();
        searchEdit_->setPlaceholderText(QStringLiteral("Filter your installed mods…"));
        sortCombo_->hide();
        viewToggle_->show();
        loadMoreButton_->hide();
        loadInstalled();
    } else {
        page_ = QStringLiteral("discover");
        pages_->setCurrentIndex(0);
        pageTitle_->setText(QStringLiteral("Discover Friday Night Funkin’ mods"));
        pageSubtitle_->setText(QStringLiteral("Find community content, review real GameBanana stats, and install the file you choose."));
        searchEdit_->show();
        searchEdit_->setPlaceholderText(QStringLiteral("Search mods, tools, sounds…"));
        sortCombo_->show();
        viewToggle_->show();
        loadDiscover(true);
    }
    animatePageTransition();
}

void MainWindow::loadDiscover(bool reset) {
    if (reset) pageNumber_ = 1;
    if (pageNumber_ == 1) {
        discoverList_->clear();
        discoverList_->hide();
        resultsLabel_->setText(query_.isEmpty() ? QStringLiteral("Loading popular mods…") : QStringLiteral("Searching GameBanana…"));
        discoverEmpty_->hide();
        moreResults_ = false;
        loadMoreButton_->setEnabled(false);
        loadMoreButton_->hide();
    } else {
        loadMoreButton_->setEnabled(false);
        loadMoreButton_->setText(QStringLiteral("Loading…"));
    }
    activeListRequest_ = query_.isEmpty()
        ? client_->browse(pageNumber_, sort_)
        : client_->search(query_, pageNumber_);
}

void MainWindow::appendRemoteRecords(const QJsonArray& records, bool more, const QString& error, bool append) {
    if (!append) discoverList_->clear();
    if (!error.isEmpty()) {
        resultsLabel_->setText(QStringLiteral("GameBanana is unavailable right now."));
        loadMoreButton_->hide();
        if (!append) {
            discoverEmpty_->setText(error + QStringLiteral("\n\nCheck your connection and try again."));
            discoverList_->hide();
            discoverEmpty_->show();
        }
        updateConnection(QStringLiteral("GameBanana unavailable"), true);
        return;
    }
    for (const QJsonValue& value : records) {
        const QJsonObject record = value.toObject();
        const QString fallback = record.value(QStringLiteral("_sModelName")).toString(QStringLiteral("Mod"));
        addCard(discoverList_, ModInfo::fromGameBanana(record, fallback));
    }
    const int count = discoverList_->count();
    resultsLabel_->setText(query_.isEmpty()
        ? QStringLiteral("%1 popular mods").arg(count)
        : QStringLiteral("%1 results for “%2”").arg(count).arg(query_));
    moreResults_ = more;
    loadMoreButton_->setVisible(moreResults_);
    loadMoreButton_->setEnabled(moreResults_);
    loadMoreButton_->setText(QStringLiteral("Load more"));
    discoverList_->setVisible(count > 0);
    discoverEmpty_->setText(query_.isEmpty()
        ? QStringLiteral("No mods are available right now. Try again in a moment.")
        : QStringLiteral("No results found. Try a shorter or different search."));
    discoverEmpty_->setVisible(count == 0);
    updateConnection(QStringLiteral("Online · GameBanana"));
}

void MainWindow::addCard(QListWidget* list, const ModInfo& item) {
    auto* row = new QListWidgetItem(list);
    row->setData(Qt::UserRole, QVariant::fromValue(item));
    row->setSizeHint(gridView_ ? QSize(308, 300) : QSize(0, 124));
    auto* card = new ClickableCard(list);

    QHBoxLayout* rowLayout = nullptr;
    QVBoxLayout* gridLayout = nullptr;
    if (gridView_) {
        gridLayout = new QVBoxLayout(card);
        gridLayout->setContentsMargins(11, 11, 11, 12);
        gridLayout->setSpacing(9);
    } else {
        rowLayout = new QHBoxLayout(card);
        rowLayout->setContentsMargins(12, 10, 14, 10);
        rowLayout->setSpacing(14);
    }

    auto* preview = new CardPreview;
    preview->setTextFormat(Qt::PlainText);
    preview->setText(QStringLiteral("FNF"));
    preview->setObjectName(QStringLiteral("preview"));
    preview->setAlignment(Qt::AlignCenter);
    if (gridView_) {
        preview->setMinimumWidth(0);
        preview->setFixedHeight(132);
        preview->setSizePolicy(QSizePolicy::Expanding, QSizePolicy::Fixed);
    } else {
        preview->setFixedSize(158, 102);
    }
    if (!item.local && !item.images.isEmpty()) {
        const QString url = item.images.first();
        preview->setProperty("imageUrl", url);
        if (imageCache_.contains(url)) {
            preview->setText(QString());
            preview->setCover(imageCache_.value(url));
        } else {
            loadImage(url);
        }
    } else if (item.local && !item.previewPath.isEmpty()) {
        preview->setProperty("localImagePath", item.previewPath);
        QPixmap pixmap(item.previewPath);
        if (!pixmap.isNull()) {
            preview->setText(QString());
            preview->setCover(pixmap);
        }
    } else {
        preview->setText(item.name.left(2).toUpper());
    }
    preview->setToolTip(item.name);
    if (gridLayout) gridLayout->addWidget(preview);
    else rowLayout->addWidget(preview, 0, Qt::AlignVCenter);

    auto* details = new QVBoxLayout;
    details->setContentsMargins(0, 0, 0, 0);
    details->setSpacing(gridView_ ? 6 : 7);
    auto* titleRow = new QHBoxLayout;
    titleRow->setSpacing(6);
    auto* title = makeLabel(item.name, QStringLiteral("cardTitle"));
    title->setWordWrap(gridView_);
    title->setMinimumWidth(0);
    title->setToolTip(item.name);
    title->setTextInteractionFlags(Qt::TextSelectableByMouse);
    titleRow->addWidget(title, 1);
    if (item.official) {
        auto* official = makeLabel(QStringLiteral("OFFICIAL"), QStringLiteral("badge"));
        titleRow->addWidget(official, 0, Qt::AlignTop);
    }
    if (item.local) {
        auto* installed = makeLabel(QStringLiteral("INSTALLED"), QStringLiteral("badge"));
        installed->setStyleSheet(QStringLiteral("background:#1a3a31;color:#a5e0c7;"));
        titleRow->addWidget(installed, 0, Qt::AlignTop);
    } else if (item.model != QStringLiteral("Mod")) {
        titleRow->addWidget(makeLabel(item.model.toUpper(), QStringLiteral("badge")), 0, Qt::AlignTop);
    }
    details->addLayout(titleRow);

    auto* stats = makeLabel(item.cardStats(), QStringLiteral("cardStats"));
    stats->setWordWrap(true);
    details->addWidget(stats, 1);
    QString secondary;
    if (item.local) secondary = QStringLiteral("%1  ·  %2").arg(humanSize(item.installedBytes), item.engine);
    else if (item.engine != QStringLiteral("Other")) secondary = item.engine;
    if (!secondary.isEmpty()) {
        auto* engine = makeLabel(secondary);
        engine->setStyleSheet(QStringLiteral("color:#81899e;font-size:11px;"));
        details->addWidget(engine);
    }
    if (gridLayout) gridLayout->addLayout(details, 1);
    else rowLayout->addLayout(details, 1);

    card->setAccessibleName(item.name);
    card->activated = [this, item] { openDetails(item); };
    card->enableChildClicks();
    list->setItemWidget(row, card);

    const int cardIndex = list->count();
    if (animationsEnabled_ && cardIndex <= 10) {
        auto* opacity = new QGraphicsOpacityEffect(card);
        opacity->setOpacity(0.0);
        card->setGraphicsEffect(opacity);
        auto* entrance = new QPropertyAnimation(opacity, "opacity", card);
        entrance->setDuration(190);
        entrance->setStartValue(0.0);
        entrance->setEndValue(1.0);
        entrance->setEasingCurve(QEasingCurve::OutCubic);
        const int delayMs = qMin((cardIndex - 1) * 14, 110);
        QTimer::singleShot(delayMs, card, [card, opacity, entrance] {
            QObject::connect(entrance, &QPropertyAnimation::finished, card, [card, opacity] {
                if (card->graphicsEffect() == opacity) card->setGraphicsEffect(nullptr);
            });
            entrance->start(QAbstractAnimation::DeleteWhenStopped);
        });
    }
}

void MainWindow::loadInstalled() {
    installedList_->clear();
    QDir root(modsFolder_);
    if (!root.exists()) root.mkpath(QStringLiteral("."));
    const QFileInfoList entries = root.entryInfoList(QDir::Dirs | QDir::NoDotAndDotDot, QDir::Name | QDir::IgnoreCase);
    int count = 0;
    int totalInstalled = 0;
    for (const QFileInfo& entry : entries) {
        if (entry.fileName().startsWith('.') || entry.isSymLink()) continue;
        const QString path = entry.canonicalFilePath();
        const QString canonicalRoot = root.canonicalPath();
        if (path.isEmpty() || canonicalRoot.isEmpty()
            || QFileInfo(path).absolutePath() != canonicalRoot) continue;
        if (!QDir(path).entryList({QStringLiteral(".funkforge-installing-*")}, QDir::Files | QDir::Hidden).isEmpty()) continue;
        ++totalInstalled;

        qint64 bytes = 0;
        QString previewPath;
        QDirIterator iterator(path, QDir::Files | QDir::NoSymLinks, QDirIterator::Subdirectories);
        while (iterator.hasNext()) {
            const QString filePath = iterator.next();
            const QFileInfo fileInfo = iterator.fileInfo();
            const QString relative = QDir(path).relativeFilePath(filePath);
            if (relative.count('/') > 6 || relative.count('\\') > 6) continue;
            bytes += fileInfo.size();
            if (previewPath.isEmpty() && QStringList{QStringLiteral("png"), QStringLiteral("jpg"), QStringLiteral("jpeg"), QStringLiteral("webp"), QStringLiteral("gif")}.contains(fileInfo.suffix().toLower())) {
                const QString candidate = fileInfo.canonicalFilePath();
                if (candidate.startsWith(path + QDir::separator())) previewPath = candidate;
            }
        }
        const QJsonObject metadata = readJsonObject(QDir(path).filePath(QStringLiteral(".funkforge_meta.json")));
        const ModInfo local = ModInfo::fromInstalledFolder(path, entry.fileName(), bytes, metadata, previewPath);
        if (!query_.isEmpty() && !local.name.contains(query_, Qt::CaseInsensitive)) continue;
        addCard(installedList_, local);
        ++count;
    }
    installedButton_->setText(QStringLiteral("▣   Installed · %1").arg(totalInstalled));
    installedButton_->setToolTip(QStringLiteral("%1 installed mod(s)").arg(totalInstalled));
    installedList_->setVisible(count > 0);
    if (query_.isEmpty()) {
        installedEmpty_->setText(QStringLiteral("Your library is empty. Browse Discover to find a mod."));
    } else {
        installedEmpty_->setText(QStringLiteral("No installed items match “%1”.").arg(query_));
    }
    installedEmpty_->setVisible(count == 0);
}

void MainWindow::loadHistory() {
    historyList_->clear();
    QFile file(historyFile());
    QJsonArray events;
    if (file.open(QIODevice::ReadOnly)) {
        QJsonParseError error;
        const QJsonDocument doc = QJsonDocument::fromJson(file.readAll(), &error);
        if (error.error == QJsonParseError::NoError && doc.isArray()) events = doc.array();
    }
    for (const QJsonValue& value : events) {
        const QJsonObject entry = value.toObject();
        const QString kind = entry.value(QStringLiteral("kind")).toString(QStringLiteral("Activity"));
        const QString name = entry.value(QStringLiteral("name")).toString(QStringLiteral("Unknown item"));
        const QString detail = entry.value(QStringLiteral("detail")).toString();
        const qint64 timestamp = entry.value(QStringLiteral("ts")).toVariant().toLongLong();
        const QString when = timestamp > 0
            ? QDateTime::fromMSecsSinceEpoch(timestamp).toLocalTime().toString(QStringLiteral("MMM d, yyyy · h:mm AP"))
            : QStringLiteral("Date unavailable");
        auto* item = new QListWidgetItem(historyList_);
        item->setSizeHint(QSize(0, 66));
        auto* row = new QFrame;
        row->setObjectName(QStringLiteral("folderCard"));
        auto* layout = new QHBoxLayout(row);
        layout->setContentsMargins(14, 9, 14, 9);
        auto* icon = makeLabel(kind == QStringLiteral("install") ? QStringLiteral("↓")
            : kind == QStringLiteral("remove") ? QStringLiteral("×") : QStringLiteral("⚙"));
        icon->setStyleSheet(QStringLiteral("color:#bbaeff;font-size:20px;font-weight:700;"));
        icon->setFixedWidth(26);
        layout->addWidget(icon);
        auto* textLayout = new QVBoxLayout;
        auto* title = makeLabel(QStringLiteral("%1 · %2").arg(kind.left(1).toUpper() + kind.mid(1), name));
        title->setStyleSheet(QStringLiteral("font-weight:700;"));
        auto* subtitle = makeLabel(detail.isEmpty() ? when : QStringLiteral("%1   ·   %2").arg(when, detail));
        subtitle->setStyleSheet(QStringLiteral("color:#8f96a9;font-size:11px;"));
        subtitle->setWordWrap(true);
        textLayout->addWidget(title);
        textLayout->addWidget(subtitle);
        layout->addLayout(textLayout, 1);
        historyList_->setItemWidget(item, row);
    }
    historyList_->setVisible(!events.isEmpty());
    historyEmpty_->setVisible(events.isEmpty());
}

void MainWindow::openDetails(const ModInfo& item) {
    if (item.local) {
        auto* dialog = new QDialog(this);
        dialog->setAttribute(Qt::WA_DeleteOnClose);
        dialog->setWindowTitle(item.name);
        dialog->resize(680, 540);
        auto* layout = new QVBoxLayout(dialog);
        auto* heading = makeLabel(item.name);
        heading->setStyleSheet(QStringLiteral("font-size:22px;font-weight:800;"));
        layout->addWidget(heading);
        layout->addWidget(createStatsWidget(item, dialog));
        auto* description = makeLabel(QStringLiteral("This folder is installed locally. Use the actions below to open, launch, or remove it."));
        description->setWordWrap(true);
        description->setStyleSheet(QStringLiteral("color:#aeb4c4;padding:8px 0;"));
        layout->addWidget(description);
        auto* actions = new QHBoxLayout;
        auto* openFolder = new QPushButton(QStringLiteral("Open folder"));
        openFolder->setObjectName(QStringLiteral("quietButton"));
        actions->addWidget(openFolder);
        const QString sourceUrl = releaseUrlFromMeta(item.raw);
        auto* source = new QPushButton(QStringLiteral("View source"));
        source->setObjectName(QStringLiteral("quietButton"));
        source->setEnabled(!sourceUrl.isEmpty());
        actions->addWidget(source);
        auto* launch = new QPushButton(QStringLiteral("Launch game"));
        launch->setObjectName(QStringLiteral("quietButton"));
        const QStringList executableExtensions = {
#ifdef Q_OS_WIN
            QStringLiteral("exe")
#elif defined(Q_OS_MACOS) || defined(Q_OS_MAC)
            QStringLiteral("app"), QStringLiteral("sh"), QStringLiteral("x86_64"), QStringLiteral("bin"), QStringLiteral("*")
#else
            QStringLiteral("sh"), QStringLiteral("x86_64"), QStringLiteral("bin"), QStringLiteral("*")
#endif
        };
        const QStringList executables = findLocalFiles(item.directory, executableExtensions);
        launch->setEnabled(!executables.isEmpty());
        description->setText(executables.isEmpty()
            ? QStringLiteral("No standalone executable was detected. This appears to be a files-only mod pack; open its folder to use the files with the game.")
            : QStringLiteral("A launchable executable was detected. Use the actions below to open, launch, or remove this install."));
        actions->addWidget(launch);
        actions->addStretch();
        auto* remove = new QPushButton(QStringLiteral("Remove"));
        remove->setObjectName(QStringLiteral("quietButton"));
        remove->setStyleSheet(QStringLiteral("color:#f29a9e;border-color:#56343d;"));
        actions->addWidget(remove);
        layout->addLayout(actions);
        connect(openFolder, &QPushButton::clicked, dialog, [path = item.directory] {
            QDesktopServices::openUrl(QUrl::fromLocalFile(path));
        });
        connect(source, &QPushButton::clicked, dialog, [sourceUrl] {
            if (!sourceUrl.isEmpty()) QDesktopServices::openUrl(QUrl(sourceUrl));
        });
        connect(launch, &QPushButton::clicked, dialog, [this, dialog, executables, item] {
            if (executables.isEmpty()) return;
            const QString target = executables.first();
            QString program = target;
            QStringList arguments;
#if defined(Q_OS_MACOS) || defined(Q_OS_MAC)
            if (QFileInfo(target).isDir() && QFileInfo(target).suffix().compare(QStringLiteral("app"), Qt::CaseInsensitive) == 0) {
                program = QStringLiteral("/usr/bin/open");
                arguments.push_back(target);
            }
#endif
            if (QProcess::startDetached(program, arguments, QFileInfo(target).absolutePath())) {
                recordHistory(QStringLiteral("launch"), item.name, target);
                dialog->accept();
            } else {
                QMessageBox::warning(dialog, QStringLiteral("Could not launch"), QStringLiteral("The game executable could not be started."));
            }
        });
        connect(remove, &QPushButton::clicked, dialog, [this, dialog, item] {
            if (QMessageBox::question(dialog, QStringLiteral("Remove mod"),
                    QStringLiteral("Remove “%1” from this computer? Its files will be deleted.").arg(item.name)) != QMessageBox::Yes) return;
            const QString canonicalRoot = QFileInfo(modsFolder_).canonicalFilePath();
            const QString canonicalTarget = QFileInfo(item.directory).canonicalFilePath();
            if (canonicalRoot.isEmpty() || canonicalTarget.isEmpty()
                || QFileInfo(canonicalTarget).absolutePath() != canonicalRoot) {
                QMessageBox::critical(dialog, QStringLiteral("Unsafe folder"), QStringLiteral("FunkForge refused to remove a folder outside the configured Mods directory."));
                return;
            }
            std::error_code error;
            std::filesystem::remove_all(std::filesystem::u8path(canonicalTarget.toUtf8().constData()), error);
            if (error) {
                QMessageBox::critical(dialog, QStringLiteral("Remove failed"), QString::fromLocal8Bit(error.message().c_str()));
                return;
            }
            recordHistory(QStringLiteral("remove"), item.name, QStringLiteral("Removed from %1").arg(modsFolder_));
            dialog->accept();
            loadInstalled();
        });
        dialog->open();
        return;
    }

    auto* dialog = new QDialog(this);
    dialog->setAttribute(Qt::WA_DeleteOnClose);
    dialog->setWindowTitle(item.name);
    dialog->resize(780, 760);
    auto* layout = new QVBoxLayout(dialog);
    layout->setContentsMargins(22, 20, 22, 20);
    layout->setSpacing(12);

    auto* titleRow = new QHBoxLayout;
    auto* title = makeLabel(item.name);
    title->setStyleSheet(QStringLiteral("font-size:22px;font-weight:800;"));
    title->setWordWrap(true);
    titleRow->addWidget(title, 1);
    auto* modelBadge = makeLabel(item.model.toUpper(), QStringLiteral("badge"));
    titleRow->addWidget(modelBadge, 0, Qt::AlignTop);
    layout->addLayout(titleRow);
    if (item.local ? !item.previewPath.isEmpty() : !item.images.isEmpty()) {
        auto* heroImage = makeLabel(item.local ? QString() : QStringLiteral("Loading preview…"), QStringLiteral("preview"));
        heroImage->setObjectName(QStringLiteral("preview"));
        heroImage->setAlignment(Qt::AlignCenter);
        heroImage->setMinimumHeight(128);
        heroImage->setMaximumHeight(188);
        if (item.local) {
            QPixmap pixmap(item.previewPath);
            if (!pixmap.isNull()) heroImage->setPixmap(pixmap.scaled(720, 188, Qt::KeepAspectRatio, Qt::SmoothTransformation));
        } else {
            const QString url = item.images.first();
            heroImage->setProperty("imageUrl", url);
            if (imageCache_.contains(url)) heroImage->setPixmap(imageCache_.value(url).scaled(720, 188, Qt::KeepAspectRatio, Qt::SmoothTransformation));
            else loadImage(url);
        }
        layout->addWidget(heroImage);
    }

    auto* statsHolder = new QWidget(dialog);
    auto* statsLayout = new QVBoxLayout(statsHolder);
    statsLayout->setContentsMargins(0, 0, 0, 0);
    statsLayout->addWidget(createStatsWidget(item, statsHolder));
    layout->addWidget(statsHolder);

    auto* descriptionTitle = makeLabel(QStringLiteral("About this release"));
    descriptionTitle->setStyleSheet(QStringLiteral("font-size:14px;font-weight:700;"));
    layout->addWidget(descriptionTitle);
    auto* description = new QTextBrowser(dialog);
    description->setOpenExternalLinks(false);
    description->setPlainText(QStringLiteral("Loading the official description and download files…"));
    description->setMinimumHeight(115);
    description->setMaximumHeight(190);
    layout->addWidget(description);

    auto* filesTitle = makeLabel(QStringLiteral("Download file"));
    filesTitle->setStyleSheet(QStringLiteral("font-size:14px;font-weight:700;"));
    layout->addWidget(filesTitle);
    auto* filesList = new QListWidget(dialog);
    filesList->setMaximumHeight(150);
    filesList->setSelectionMode(QAbstractItemView::SingleSelection);
    filesList->setStyleSheet(QStringLiteral("QListWidget::item { padding:8px; border-bottom:1px solid #262b38; } QListWidget::item:selected { background:#2b2750; }"));
    layout->addWidget(filesList);
    auto* fileHint = makeLabel(QStringLiteral("FunkForge checks the HTTPS download response and safely extracts ZIP files before adding them to your library."));
    fileHint->setStyleSheet(QStringLiteral("color:#8991a5;font-size:11px;"));
    fileHint->setWordWrap(true);
    layout->addWidget(fileHint);
    auto* progress = new QProgressBar(dialog);
    progress->setRange(0, 100);
    progress->setValue(0);
    progress->hide();
    layout->addWidget(progress);
    auto* status = makeLabel(QString());
    status->setStyleSheet(QStringLiteral("color:#aeb4c4;font-size:11px;"));
    layout->addWidget(status);

    auto* actions = new QHBoxLayout;
    auto* source = new QPushButton(QStringLiteral("View on GameBanana"));
    source->setObjectName(QStringLiteral("quietButton"));
    actions->addWidget(source);
    actions->addStretch();
    auto* close = new QPushButton(QStringLiteral("Close"));
    close->setObjectName(QStringLiteral("quietButton"));
    actions->addWidget(close);
    auto* install = new QPushButton(QStringLiteral("Install selected file"));
    install->setObjectName(QStringLiteral("primaryButton"));
    install->setEnabled(false);
    actions->addWidget(install);
    layout->addLayout(actions);
    connect(close, &QPushButton::clicked, dialog, &QDialog::accept);
    connect(source, &QPushButton::clicked, dialog, [url = item.url] {
        if (!url.isEmpty()) QDesktopServices::openUrl(QUrl(url));
    });

    auto selectedFiles = std::make_shared<QVector<ModFile>>();
    connect(install, &QPushButton::clicked, dialog, [this, item, filesList, selectedFiles, install, progress, status] {
        const int index = filesList->currentRow() >= 0 ? filesList->currentRow() : 0;
        if (index < 0 || index >= selectedFiles->size()) return;
        filesList->setCurrentRow(index);
        install->setEnabled(false);
        progress->show();
        progress->setRange(0, 0);
        status->setText(QStringLiteral("Starting a secure download…"));
        client_->install(item, selectedFiles->at(index), modsFolder_);
    });
    connect(client_, &GameBananaClient::installProgress, dialog, [progress, status](qint64 received, qint64 total) {
        if (total > 0) {
            progress->setRange(0, 100);
            progress->setValue(static_cast<int>(std::min<qint64>(100, received * 100 / total)));
            status->setText(QStringLiteral("Downloading %1 of %2…").arg(humanSize(received), humanSize(total)));
        } else {
            progress->setRange(0, 0);
            status->setText(QStringLiteral("Downloading %1…").arg(humanSize(received)));
        }
    });
    connect(client_, &GameBananaClient::installFinished, dialog, [this, dialog, install, progress, status](const InstallOutcome& outcome) {
        progress->hide();
        if (outcome.ok) {
            status->setStyleSheet(QStringLiteral("color:#7fd4b0;font-size:11px;"));
            status->setText(QStringLiteral("Installed “%1” successfully.").arg(outcome.name));
            QMessageBox::information(dialog, QStringLiteral("Install complete"),
                                     QStringLiteral("%1 is now in your Mods folder.\n\n%2").arg(outcome.name, outcome.directory));
            dialog->accept();
        } else {
            status->setStyleSheet(QStringLiteral("color:#f29a9e;font-size:11px;"));
            status->setText(outcome.error);
            install->setEnabled(true);
        }
    });

    const quint64 requestId = client_->fetchDetails(item.model, item.id);
    QPointer<QDialog> guard(dialog);
    connect(client_, &GameBananaClient::detailsFinished, dialog,
            [this, guard, requestId, item, description, filesList, selectedFiles, install, status, statsHolder, statsLayout]
            (quint64 resultId, const QJsonObject& profile, const QString& error) {
        if (!guard || resultId != requestId) return;
        if (!error.isEmpty()) {
            description->setPlainText(QStringLiteral("Could not load GameBanana details: %1\n\nNothing will be installed unless a real downloadable file is returned. You can still open the source page.").arg(error));
            filesList->addItem(QStringLiteral("File list unavailable"));
            install->setEnabled(false);
            return;
        }
        ModInfo details = ModInfo::fromGameBanana(profile, item.model);
        if (details.name == QStringLiteral("Untitled")) details.name = item.name;
        if (details.author == QStringLiteral("Unknown")) details.author = item.author;
        if (details.id.isEmpty()) details.id = item.id;
        if (details.url.isEmpty()) details.url = item.url;
        if (details.metrics.isEmpty()) details.metrics = item.metrics;
        if (details.images.isEmpty()) details.images = item.images;
        if (!details.added) details.added = item.added;
        if (!details.modified) details.modified = item.modified;
        clearLayout(statsLayout);
        statsLayout->addWidget(createStatsWidget(details, statsHolder));
        description->setPlainText(plainDescription(profile.value(QStringLiteral("_sText")).toString()).isEmpty()
            ? QStringLiteral("No description was provided by GameBanana.")
            : plainDescription(profile.value(QStringLiteral("_sText")).toString()));
        *selectedFiles = filesFromProfile(profile);
        filesList->clear();
        for (const ModFile& file : *selectedFiles) {
            auto* row = new QListWidgetItem(QStringLiteral("%1   ·   %2").arg(file.name, humanSize(static_cast<qint64>(file.size))));
            filesList->addItem(row);
        }
        if (selectedFiles->isEmpty()) {
            filesList->addItem(QStringLiteral("No downloadable file was returned by GameBanana."));
            status->setText(QStringLiteral("Open the source page to choose a file; FunkForge will not guess a download URL."));
            install->setText(QStringLiteral("No file available"));
            install->setEnabled(false);
        } else {
            filesList->setCurrentRow(0);
            install->setEnabled(true);
            status->setText(QStringLiteral("Choose a file. The original download filename is preserved."));
        }
    });
    dialog->open();
}

void MainWindow::openSettings() {
    auto* dialog = new QDialog(this);
    dialog->setAttribute(Qt::WA_DeleteOnClose);
    dialog->setWindowTitle(QStringLiteral("FunkForge Settings"));
    dialog->setWindowIcon(windowIcon());
    dialog->setObjectName(QStringLiteral("settingsDialog"));
    dialog->setMinimumSize(620, 560);
    dialog->resize(680, 620);

    auto* layout = new QVBoxLayout(dialog);
    layout->setContentsMargins(22, 20, 22, 18);
    layout->setSpacing(12);

    auto* header = new QHBoxLayout;
    auto* icon = makeLabel(QString());
    icon->setPixmap(QPixmap(QStringLiteral(":/icons/funkforge.png"))
                        .scaled(42, 42, Qt::KeepAspectRatio, Qt::SmoothTransformation));
    icon->setFixedSize(42, 42);
    header->addWidget(icon, 0, Qt::AlignTop);
    auto* headerText = new QVBoxLayout;
    headerText->setSpacing(3);
    auto* heading = makeLabel(QStringLiteral("Settings"));
    heading->setStyleSheet(QStringLiteral("font-size:22px;font-weight:800;"));
    headerText->addWidget(heading);
    auto* intro = makeLabel(QStringLiteral("Make FunkForge feel right and keep your library organized."));
    intro->setStyleSheet(QStringLiteral("color:#9299ac;"));
    headerText->addWidget(intro);
    header->addLayout(headerText, 1);
    layout->addLayout(header);

    auto* settingsScroll = new QScrollArea(dialog);
    settingsScroll->setObjectName(QStringLiteral("settingsScroll"));
    settingsScroll->setFrameShape(QFrame::NoFrame);
    settingsScroll->setWidgetResizable(true);
    settingsScroll->setHorizontalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
    auto* settingsContent = new QWidget(settingsScroll);
    settingsContent->setObjectName(QStringLiteral("settingsContent"));
    auto* sections = new QVBoxLayout(settingsContent);
    sections->setContentsMargins(0, 0, 0, 0);
    sections->setSpacing(12);
    settingsScroll->setWidget(settingsContent);
    layout->addWidget(settingsScroll, 1);

    auto* libraryCard = new QFrame(settingsContent);
    libraryCard->setObjectName(QStringLiteral("settingsCard"));
    auto* libraryLayout = new QVBoxLayout(libraryCard);
    libraryLayout->setContentsMargins(15, 13, 15, 13);
    libraryLayout->setSpacing(8);
    auto* libraryTitle = makeLabel(QStringLiteral("Library"), QStringLiteral("settingsSectionTitle"));
    libraryLayout->addWidget(libraryTitle);
    auto* folderEdit = new QLineEdit(modsFolder_, libraryCard);
    folderEdit->setToolTip(modsFolder_);
    auto* folderRow = new QHBoxLayout;
    folderRow->setSpacing(8);
    auto* folderLabel = makeLabel(QStringLiteral("Mods folder"));
    folderLabel->setMinimumWidth(92);
    folderRow->addWidget(folderLabel);
    folderRow->addWidget(folderEdit, 1);
    auto* browse = new QPushButton(QStringLiteral("Browse…"), libraryCard);
    browse->setObjectName(QStringLiteral("quietButton"));
    folderRow->addWidget(browse);
    libraryLayout->addLayout(folderRow);
    auto* folderHelp = makeLabel(QStringLiteral("Installed mods live here. Changing the folder does not move existing files."), QStringLiteral("settingsHelper"));
    folderHelp->setWordWrap(true);
    libraryLayout->addWidget(folderHelp);
    connect(browse, &QPushButton::clicked, dialog, [dialog, folderEdit] {
        const QString selected = QFileDialog::getExistingDirectory(dialog, QStringLiteral("Choose your Mods folder"), folderEdit->text());
        if (!selected.isEmpty()) folderEdit->setText(QDir::cleanPath(selected));
    });

    auto* gameRow = new QHBoxLayout;
    gameRow->setSpacing(8);
    auto* gameLabel = makeLabel(QStringLiteral("Game executable"));
    gameLabel->setMinimumWidth(92);
    gameRow->addWidget(gameLabel);
    auto* gameExeEdit = new QLineEdit(gameExe_, libraryCard);
    gameExeEdit->setPlaceholderText(QStringLiteral("Not set (optional)"));
    gameExeEdit->setToolTip(QStringLiteral("Optional: launch Friday Night Funkin’ from FunkForge."));
    gameRow->addWidget(gameExeEdit, 1);
    auto* gameBrowse = new QPushButton(QStringLiteral("Browse…"), libraryCard);
    gameBrowse->setObjectName(QStringLiteral("quietButton"));
    gameRow->addWidget(gameBrowse);
    libraryLayout->addLayout(gameRow);
    auto* gameHelp = makeLabel(QStringLiteral("Optional — lets you start Friday Night Funkin’ without leaving the app."), QStringLiteral("settingsHelper"));
    gameHelp->setWordWrap(true);
    libraryLayout->addWidget(gameHelp);
    sections->addWidget(libraryCard);
    connect(gameBrowse, &QPushButton::clicked, dialog, [dialog, gameExeEdit] {
#if defined(Q_OS_WIN)
        const QString filter = QStringLiteral("Windows applications (*.exe);;All files (*)");
#elif defined(Q_OS_MACOS) || defined(Q_OS_MAC)
        const QString filter = QStringLiteral("Applications (*.app);;All files (*)");
#else
        const QString filter = QStringLiteral("Executable files (*);;All files (*)");
#endif
        const QString selected = QFileDialog::getOpenFileName(dialog, QStringLiteral("Choose Friday Night Funkin’"),
                                                               gameExeEdit->text(), filter);
        if (!selected.isEmpty()) gameExeEdit->setText(QDir::cleanPath(selected));
    });

    auto* appearanceCard = new QFrame(settingsContent);
    appearanceCard->setObjectName(QStringLiteral("settingsCard"));
    auto* appearanceLayout = new QVBoxLayout(appearanceCard);
    appearanceLayout->setContentsMargins(15, 13, 15, 13);
    appearanceLayout->setSpacing(7);
    appearanceLayout->addWidget(makeLabel(QStringLiteral("Appearance & motion"), QStringLiteral("settingsSectionTitle")));
    auto* appearanceHelp = makeLabel(QStringLiteral("Choose how your mods are arranged and how much motion the app uses."), QStringLiteral("settingsHelper"));
    appearanceHelp->setWordWrap(true);
    appearanceLayout->addWidget(appearanceHelp);
    auto* viewRow = new QHBoxLayout;
    auto* viewLabel = makeLabel(QStringLiteral("Default mod view"));
    viewRow->addWidget(viewLabel, 1);
    auto* viewMode = new QComboBox(appearanceCard);
    viewMode->addItem(QStringLiteral("Grid cards"), true);
    viewMode->addItem(QStringLiteral("List rows"), false);
    viewMode->setCurrentIndex(gridView_ ? 0 : 1);
    viewMode->setMinimumWidth(150);
    viewMode->setToolTip(QStringLiteral("You can also switch Grid/List from the toolbar at any time."));
    viewRow->addWidget(viewMode);
    appearanceLayout->addLayout(viewRow);
    auto* animations = new QCheckBox(QStringLiteral("Enable smooth animations"), appearanceCard);
    animations->setChecked(animationsEnabled_);
    animations->setToolTip(QStringLiteral("Animate page changes, card entrances and button feedback."));
    appearanceLayout->addWidget(animations);
    auto* motionHelp = makeLabel(QStringLiteral("Turn this off to reduce motion. Your choice is saved on this device."), QStringLiteral("settingsHelper"));
    motionHelp->setWordWrap(true);
    appearanceLayout->addWidget(motionHelp);
    sections->addWidget(appearanceCard);

    auto* updatesCard = new QFrame(settingsContent);
    updatesCard->setObjectName(QStringLiteral("settingsCard"));
    auto* updatesLayout = new QVBoxLayout(updatesCard);
    updatesLayout->setContentsMargins(15, 13, 15, 13);
    updatesLayout->setSpacing(8);
    auto* updateRow = new QHBoxLayout;
    updateRow->addWidget(makeLabel(QStringLiteral("App updates"), QStringLiteral("settingsSectionTitle")), 1);
    auto* checkUpdates = new QPushButton(QStringLiteral("Check for updates"), updatesCard);
    checkUpdates->setObjectName(QStringLiteral("quietButton"));
    updateRow->addWidget(checkUpdates);
    updatesLayout->addLayout(updateRow);
    auto* updateStatus = makeLabel(QStringLiteral("Current version: v%1").arg(applicationVersion()), QStringLiteral("settingsHelper"));
    updateStatus->setWordWrap(true);
    updatesLayout->addWidget(updateStatus);
    sections->addWidget(updatesCard);

    connect(checkUpdates, &QPushButton::clicked, dialog, [this, checkUpdates, updateStatus] {
        checkUpdates->setEnabled(false);
        updateStatus->setText(QStringLiteral("Checking the latest stable native release…"));
        client_->checkLatestRelease(applicationVersion());
    });
    connect(client_, &GameBananaClient::updateChecked, dialog,
            [this, checkUpdates, updateStatus](const QString& latest, const QString& releaseUrl, const QString& error) {
        checkUpdates->setEnabled(true);
        if (!error.isEmpty()) {
            updateStatus->setStyleSheet(QStringLiteral("color:#f29a9e;font-size:11px;"));
            updateStatus->setText(error);
            return;
        }
        updateStatus->setStyleSheet(QStringLiteral("color:#aeb4c4;font-size:11px;"));
        const auto parseVersion = [](const QString& value) {
            QStringList parts = value.split('.');
            QVector<int> parsed;
            for (const QString& part : parts) parsed.push_back(part.toInt());
            while (parsed.size() < 3) parsed.push_back(0);
            return parsed;
        };
        const QVector<int> currentParts = parseVersion(applicationVersion());
        const QVector<int> latestParts = parseVersion(latest);
        bool newer = false;
        for (int i = 0; i < 3; ++i) {
            if (latestParts.at(i) != currentParts.at(i)) { newer = latestParts.at(i) > currentParts.at(i); break; }
        }
        if (newer) {
            updateStatus->setText(QStringLiteral("FunkForge v%1 is available. Use the release page to download it.").arg(latest));
            if (QMessageBox::question(this, QStringLiteral("Update available"),
                    QStringLiteral("FunkForge v%1 is available. Open the official release page?").arg(latest)) == QMessageBox::Yes) {
                QDesktopServices::openUrl(QUrl(releaseUrl));
            }
        } else if (latestParts == currentParts) {
            updateStatus->setText(QStringLiteral("You’re using the latest stable version (v%1).").arg(latest));
        } else {
            updateStatus->setText(QStringLiteral("This build is newer than the latest published release (v%1).").arg(latest));
        }
    });

    sections->addStretch(1);
    auto* buttons = new QDialogButtonBox(QDialogButtonBox::Save | QDialogButtonBox::Cancel, dialog);
    if (QPushButton* save = buttons->button(QDialogButtonBox::Save)) save->setObjectName(QStringLiteral("primaryButton"));
    if (QPushButton* cancel = buttons->button(QDialogButtonBox::Cancel)) cancel->setObjectName(QStringLiteral("quietButton"));
    layout->addWidget(buttons);
    connect(buttons, &QDialogButtonBox::accepted, dialog,
            [this, dialog, folderEdit, gameExeEdit, viewMode, animations] {
        const QString enteredPath = folderEdit->text().trimmed();
        if (enteredPath.isEmpty()) {
            QMessageBox::warning(dialog, QStringLiteral("Invalid folder"), QStringLiteral("Choose a folder that FunkForge can create or access."));
            return;
        }
        const QString path = QDir::cleanPath(enteredPath);
        if (!QDir().mkpath(path)) {
            QMessageBox::warning(dialog, QStringLiteral("Invalid folder"), QStringLiteral("Choose a folder that FunkForge can create or access."));
            return;
        }
        const QString enteredGamePath = gameExeEdit->text().trimmed();
        if (!enteredGamePath.isEmpty() && !isLaunchableGamePath(enteredGamePath)) {
            QMessageBox::warning(dialog, QStringLiteral("Invalid game executable"),
                                 QStringLiteral("Choose an existing game executable or clear the field to leave game launch unset."));
            return;
        }
        const QString gamePath = enteredGamePath.isEmpty() ? QString() : QDir::cleanPath(enteredGamePath);
        const bool folderChanged = modsFolder_ != path;
        const bool gamePathChanged = gameExe_ != gamePath;
        modsFolder_ = path;
        gameExe_ = gamePath;
        animationsEnabled_ = animations->isChecked();
        QSettings settings;
        settings.setValue(QStringLiteral("modsFolder"), modsFolder_);
        settings.setValue(QStringLiteral("gameExe"), gameExe_);
        settings.setValue(QStringLiteral("animationsEnabled"), animationsEnabled_);
        updateFolderLabel();
        updateGameLaunchButton();
        setGridView(viewMode->currentData().toBool());
        if (!animationsEnabled_) {
            if (pageTransition_) pageTransition_->stop();
            if (pagesOpacity_) pagesOpacity_->setOpacity(1.0);
            const auto buttonsInApp = findChildren<QAbstractButton*>();
            for (QAbstractButton* button : buttonsInApp) {
                auto* effect = qobject_cast<QGraphicsOpacityEffect*>(button->graphicsEffect());
                if (effect && effect->objectName() == QStringLiteral("buttonPressOpacity")) {
                    button->setGraphicsEffect(nullptr);
                }
            }
        }
        if (folderChanged) {
            recordHistory(QStringLiteral("settings"), QStringLiteral("Mods folder"), modsFolder_);
            loadInstalled();
        }
        if (gamePathChanged) {
            recordHistory(QStringLiteral("settings"), QStringLiteral("Game executable"),
                          gameExe_.isEmpty() ? QStringLiteral("Cleared") : gameExe_);
        }
        dialog->accept();
    });
    connect(buttons, &QDialogButtonBox::rejected, dialog, &QDialog::reject);
    dialog->open();
}

void MainWindow::chooseModsFolder() {
    const QString selected = QFileDialog::getExistingDirectory(this, QStringLiteral("Choose your Mods folder"), modsFolder_);
    if (selected.isEmpty()) return;
    modsFolder_ = QDir::cleanPath(selected);
    QSettings settings;
    settings.setValue(QStringLiteral("modsFolder"), modsFolder_);
    updateFolderLabel();
    recordHistory(QStringLiteral("settings"), QStringLiteral("Mods folder"), modsFolder_);
    loadInstalled();
}

void MainWindow::updateFolderLabel() {
    if (!folderLabel_) return;
    const QFontMetrics metrics(folderLabel_->font());
    folderLabel_->setText(metrics.elidedText(modsFolder_, Qt::ElideMiddle, 180));
    folderLabel_->setToolTip(modsFolder_);
}

void MainWindow::updateConnection(const QString& message, bool error) {
    if (!connectionLabel_) return;
    connectionLabel_->setText(QStringLiteral("●  %1").arg(message));
    connectionLabel_->setStyleSheet(error
        ? QStringLiteral("color:#f09ca4;font-size:11px;")
        : QStringLiteral("color:#8cd7b4;font-size:11px;"));
}

void MainWindow::loadImage(const QString& url) {
    if (imageCache_.contains(url)) {
        applyImage(url, imageCache_.value(url));
        return;
    }
    client_->fetchImage(url);
}

void MainWindow::applyImage(const QString& url, const QPixmap& pixmap) {
    const auto labels = findChildren<QLabel*>();
    for (QLabel* label : labels) {
        if (label->property("imageUrl").toString() != url) continue;
        label->setText(QString());
        if (auto* preview = dynamic_cast<CardPreview*>(label)) {
            preview->setCover(pixmap);
        } else {
            label->setPixmap(pixmap.scaled(label->size(), Qt::KeepAspectRatioByExpanding, Qt::SmoothTransformation));
        }
    }
}

QString MainWindow::historyFile() const {
    return QDir(QStandardPaths::writableLocation(QStandardPaths::AppDataLocation)).filePath(QStringLiteral("history.json"));
}

void MainWindow::recordHistory(const QString& kind, const QString& name, const QString& detail) {
    const QString path = historyFile();
    QDir().mkpath(QFileInfo(path).absolutePath());
    QJsonArray events;
    QFile existing(path);
    if (existing.open(QIODevice::ReadOnly)) {
        QJsonParseError parseError;
        const QJsonDocument document = QJsonDocument::fromJson(existing.readAll(), &parseError);
        if (parseError.error == QJsonParseError::NoError && document.isArray()) events = document.array();
    }
    QJsonArray next;
    next.push_back(QJsonObject{{QStringLiteral("kind"), kind},
                               {QStringLiteral("name"), name},
                               {QStringLiteral("detail"), detail},
                               {QStringLiteral("ts"), QDateTime::currentMSecsSinceEpoch()}});
    for (qsizetype index = 0; index < events.size() && index < 499; ++index) next.push_back(events.at(index));
    QSaveFile file(path);
    if (file.open(QIODevice::WriteOnly)) {
        file.write(QJsonDocument(next).toJson(QJsonDocument::Indented));
        file.commit();
    }
    if (page_ == QStringLiteral("history")) loadHistory();
}

} // namespace FunkForge
