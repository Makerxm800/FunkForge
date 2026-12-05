cmake_minimum_required(VERSION 3.21)
project(FunkForge VERSION 2.2.0 LANGUAGES C CXX)

if(WIN32)
    enable_language(RC)
endif()

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_C_STANDARD 99)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_AUTOMOC ON)
set(CMAKE_AUTOUIC OFF)
set(CMAKE_AUTORCC ON)

find_package(Qt6 6.9.2 REQUIRED COMPONENTS Core Gui Widgets Network Concurrent)

add_library(miniz STATIC
    third_party/miniz/miniz.c
    third_party/miniz/miniz_tdef.c
    third_party/miniz/miniz_tinfl.c
    third_party/miniz/miniz_zip.c
)
target_include_directories(miniz PUBLIC third_party/miniz)
target_compile_definitions(miniz PRIVATE _GNU_SOURCE)

add_executable(FunkForge
    src/main.cpp
    resources.qrc
    src/main_window.h
    src/main_window.cpp
    src/gamebanana_client.h
    src/gamebanana_client.cpp
    src/mod_info.h
    src/mod_info.cpp
    src/release_info.h
    src/release_info.cpp
    src/archive_utils.h
    src/archive_utils.cpp
)
target_link_libraries(FunkForge PRIVATE
    Qt6::Core Qt6::Gui Qt6::Widgets Qt6::Network Qt6::Concurrent miniz
)
target_compile_definitions(FunkForge PRIVATE FUNKFORGE_VERSION="${PROJECT_VERSION}")
set_target_properties(FunkForge PROPERTIES
    OUTPUT_NAME "FunkForge"
    WIN32_EXECUTABLE TRUE
    MACOSX_BUNDLE TRUE
)
if(WIN32)
    configure_file(packaging/windows/FunkForge.rc "${CMAKE_CURRENT_BINARY_DIR}/FunkForge.rc" COPYONLY)
    configure_file("${CMAKE_CURRENT_SOURCE_DIR}/../assets/logo.ico" "${CMAKE_CURRENT_BINARY_DIR}/funkforge.ico" COPYONLY)
    target_sources(FunkForge PRIVATE "${CMAKE_CURRENT_BINARY_DIR}/FunkForge.rc")
    target_compile_definitions(FunkForge PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
elseif(APPLE)
    set_source_files_properties("${CMAKE_CURRENT_SOURCE_DIR}/../assets/logo.icns"
        PROPERTIES MACOSX_PACKAGE_LOCATION Resources)
    target_sources(FunkForge PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/../assets/logo.icns")
    set_target_properties(FunkForge PROPERTIES MACOSX_BUNDLE_ICON_FILE logo.icns)
endif()

add_custom_target(run
    COMMAND $<TARGET_FILE:FunkForge>
    DEPENDS FunkForge
    USES_TERMINAL
)

include(CTest)
if(BUILD_TESTING)
    add_executable(archive_utils_test
        tests/archive_utils_test.cpp
        src/archive_utils.cpp
    )
    target_include_directories(archive_utils_test PRIVATE src third_party/miniz)
    target_link_libraries(archive_utils_test PRIVATE miniz)
    add_test(NAME safe_zip_paths_and_extraction COMMAND archive_utils_test)

    add_executable(mod_info_test
        tests/mod_info_test.cpp
        src/mod_info.cpp
    )
    target_include_directories(mod_info_test PRIVATE src)
    target_link_libraries(mod_info_test PRIVATE Qt6::Core Qt6::Gui)
    add_test(NAME gamebanana_metadata_normalization COMMAND mod_info_test)

    add_executable(release_info_test
        tests/release_info_test.cpp
        src/release_info.cpp
    )
    target_include_directories(release_info_test PRIVATE src)
    target_link_libraries(release_info_test PRIVATE Qt6::Core)
    add_test(NAME native_release_selection COMMAND release_info_test)
endif()

install(TARGETS FunkForge
    BUNDLE DESTINATION .
    RUNTIME DESTINATION .
)
