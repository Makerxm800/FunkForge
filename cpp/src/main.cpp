#include "main_window.h"

#include <QApplication>
#include <QCoreApplication>
#include <QIcon>
#include <QStyleFactory>

#ifndef FUNKFORGE_VERSION
#define FUNKFORGE_VERSION "2.2.0"
#endif

int main(int argc, char* argv[]) {
    QApplication app(argc, argv);
    QCoreApplication::setOrganizationName(QStringLiteral("Makerxm800"));
    QCoreApplication::setApplicationName(QStringLiteral("FunkForge"));
    QCoreApplication::setApplicationVersion(QStringLiteral(FUNKFORGE_VERSION));
    QApplication::setStyle(QStyleFactory::create(QStringLiteral("Fusion")));
    app.setWindowIcon(QIcon(QStringLiteral(":/icons/funkforge.png")));
    app.setQuitOnLastWindowClosed(true);

    FunkForge::MainWindow window;
    window.show();
    return app.exec();
}
