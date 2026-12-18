cmake_minimum_required(VERSION 3.22.1)
project(nomreh_node_bridge LANGUAGES C CXX)

if(NOT DEFINED NOMREH_NODE_HEADERS OR NOT EXISTS "${NOMREH_NODE_HEADERS}/node.h")
    message(FATAL_ERROR "Set NOMREH_NODE_HEADERS to the headers from the matching Node.js Android build")
endif()

get_filename_component(APP_MAIN_DIR "${CMAKE_CURRENT_SOURCE_DIR}/.." ABSOLUTE)
find_library(NOMREH_NODE_LIBRARY
    NAMES node
    PATHS "${APP_MAIN_DIR}/jniLibs/${ANDROID_ABI}"
    NO_DEFAULT_PATH
    # This is an app-bundled library, not an NDK sysroot library. Android's toolchain roots
    # find_library paths by default, which silently hides this jniLibs directory.
    NO_CMAKE_FIND_ROOT_PATH
)
if(NOT NOMREH_NODE_LIBRARY)
    message(FATAL_ERROR "libnode.so is missing for ${ANDROID_ABI}; this APK must embed the on-device Node runtime")
endif()

add_library(nomreh_node_bridge SHARED node-bridge.cpp)
target_include_directories(nomreh_node_bridge PRIVATE "${NOMREH_NODE_HEADERS}")
target_compile_features(nomreh_node_bridge PRIVATE cxx_std_17)

find_library(ANDROID_LOG_LIBRARY log REQUIRED)
target_link_libraries(nomreh_node_bridge PRIVATE "${NOMREH_NODE_LIBRARY}" "${ANDROID_LOG_LIBRARY}")
