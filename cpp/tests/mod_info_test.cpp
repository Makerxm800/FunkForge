#include "mod_info.h"

#include <QCoreApplication>
#include <QJsonObject>

#include <cstdlib>
#include <iostream>

[[noreturn]] void fail(const char* message) {
    std::cerr << "FAIL: " << message << '\n';
    std::exit(1);
}

void require(bool condition, const char* message) {
    if (!condition) fail(message);
}

int main(int argc, char* argv[]) {
    QCoreApplication app(argc, argv);
    QJsonObject record{
        {QStringLiteral("_idRow"), 42},
        {QStringLiteral("_sModelName"), QStringLiteral("Mod")},
        {QStringLiteral("_sName"), QStringLiteral("Friday Night Mod")},
        {QStringLiteral("_sProfileUrl"), QStringLiteral("https://gamebanana.com/mods/42")},
        {QStringLiteral("_aSubmitter"), QJsonObject{{QStringLiteral("_sName"), QStringLiteral("Banbuds")}}},
        {QStringLiteral("_nDownloadCount"), 0},
        {QStringLiteral("_nLikeCount"), 3200},
        {QStringLiteral("_nViewCount"), 18500},
        {QStringLiteral("_tsDateAdded"), 1615896000},
        {QStringLiteral("_tsDateModified"), 1615896000},
    };
    const FunkForge::ModInfo mod = FunkForge::ModInfo::fromGameBanana(record);
    require(mod.id == QStringLiteral("42"), "parse GameBanana ID");
    require(mod.author == QStringLiteral("Banbuds"), "parse submitter name");
    require(mod.url == QStringLiteral("https://gamebanana.com/mods/42"), "preserve official GameBanana URL");
    require(mod.metrics.size() == 4, "show every returned metric/date but do not invent missing stats");
    require(mod.metrics.at(0).label == QStringLiteral("Downloads") && mod.metrics.at(0).value == QStringLiteral("0"), "show real zero-download count");
    require(mod.metrics.at(1).label == QStringLiteral("Likes") && mod.metrics.at(1).value == QStringLiteral("3.2k"), "format likes compactly");
    require(mod.metrics.at(2).label == QStringLiteral("Views") && mod.metrics.at(2).value == QStringLiteral("18.5k"), "show view count");
    require(mod.metrics.at(3).label == QStringLiteral("Published") && !mod.metrics.at(3).value.isEmpty(), "show publish date");
    require(mod.cardStats().contains(QStringLiteral("Banbuds")), "include author on the card");
    require(mod.cardStats().contains(QStringLiteral("downloads")) && mod.cardStats().contains(QStringLiteral("likes")),
            "label the compact stats row on the card");
    require(!mod.cardStats().contains(QStringLiteral("favorites"), Qt::CaseInsensitive), "do not fabricate absent GameBanana stats");

    QJsonObject extendedRecord = record;
    extendedRecord.insert(QStringLiteral("_nFavoriteCount"), 14);
    extendedRecord.insert(QStringLiteral("_nFollowerCount"), 6);
    extendedRecord.insert(QStringLiteral("_nCommentCount"), 23);
    const FunkForge::ModInfo extended = FunkForge::ModInfo::fromGameBanana(extendedRecord);
    require(extended.metrics.size() == 7, "include applicable optional stats when GameBanana returns them");
    require(extended.metrics.at(3).label == QStringLiteral("Favorites")
            && extended.metrics.at(4).label == QStringLiteral("Subscribers")
            && extended.metrics.at(5).label == QStringLiteral("Comments"),
            "label favorites, subscribers and comments accurately");

    const FunkForge::ModInfo installed = FunkForge::ModInfo::fromInstalledFolder(
        QStringLiteral("/mods/example"), QStringLiteral("Example Mod"), 1024,
        QJsonObject{{QStringLiteral("downloadName"), QStringLiteral("original-file.zip")}}, QString());
    require(installed.local && installed.installedBytes == 1024
            && installed.raw.value(QStringLiteral("downloadName")).toString() == QStringLiteral("original-file.zip"),
            "retain the original download filename in local library metadata");

    QJsonObject file{
        {QStringLiteral("_idRow"), 99},
        {QStringLiteral("_sFile"), QStringLiteral("chosen-mod.zip")},
        {QStringLiteral("_nFilesize"), 2048},
        {QStringLiteral("_tsDateAdded"), 100},
        {QStringLiteral("_sDownloadUrl"), QStringLiteral("https://gamebanana.com/dl/99")},
    };
    QJsonObject fallbackFile{
        {QStringLiteral("_idRow"), 100},
        {QStringLiteral("_sFile"), QStringLiteral("fallback-mod.zip")},
        {QStringLiteral("_tsDateAdded"), 200},
        {QStringLiteral("_sDownloadUrl"), QStringLiteral("http://gamebanana.com/dl/100")},
    };
    QJsonObject invalidFile{
        {QStringLiteral("_idRow"), QStringLiteral("../101")},
        {QStringLiteral("_sFile"), QStringLiteral("unsafe.zip")},
        {QStringLiteral("_sDownloadUrl"), QStringLiteral("http://gamebanana.com/dl/101")},
    };
    const auto files = FunkForge::filesFromProfile(QJsonObject{
        {QStringLiteral("_aFiles"), QJsonArray{file, fallbackFile, invalidFile}},
    });
    require(files.size() == 2, "reject files that do not have a trusted download URL or safe file ID");
    require(files.first().id == QStringLiteral("100")
            && files.first().url.toString() == QStringLiteral("https://gamebanana.com/dl/100"),
            "fall back to the official HTTPS URL for a valid file ID");
    require(files.last().url.toString() == QStringLiteral("https://gamebanana.com/dl/99"), "preserve the official GameBanana download URL");
    require(files.last().name == QStringLiteral("chosen-mod.zip"), "preserve the selected original filename");
    require(FunkForge::isGameBananaDownloadUrl(QUrl(QStringLiteral("https://files.gamebanana.com/mods/file.zip"))),
            "allow official GameBanana download subdomains");
    require(!FunkForge::isGameBananaDownloadUrl(QUrl(QStringLiteral("https://gamebanana.com.evil.example/file.zip"))),
            "reject lookalike external download hosts");

    bool more = false;
    const QJsonDocument list(QJsonObject{
        {QStringLiteral("_aRecords"), QJsonArray{record}},
        {QStringLiteral("_aMetadata"), QJsonObject{{QStringLiteral("_bIsComplete"), false}}},
    });
    require(FunkForge::recordsFromGameBanana(list, &more).size() == 1 && more, "parse paged GameBanana results");

    std::cout << "GameBanana metadata tests passed.\n";
    return 0;
}
