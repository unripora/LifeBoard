# Android NDK 工具链包装器（由 scripts/build-rust-android.ps1 通过
# CMAKE_TOOLCHAIN_FILE 环境变量传给 rama-boring-sys 的 CMake 构建）。
#
# 背景：rama-boring-sys 设置了 CMAKE_TOOLCHAIN_FILE 环境变量后会直接返回，
# 跳过它自己注入的 ANDROID_ABI / CMAKE_C_COMPILER_TARGET；而 NDK 的
# android.toolchain.cmake 在未指定 ANDROID_ABI 时默认按 armeabi-v7a 生成
# -march=armv7-a 标志，交叉编译 arm64 会失败。
#
# 这里从环境变量读取目标架构/平台并作为 CMake 变量注入，再委托给 NDK 官方
# 工具链；不写死路径，NDK 路径通过 ANDROID_NDK_HOME 传入。

if(NOT ANDROID_ABI)
  if(DEFINED ENV{ANDROID_ABI} AND NOT "$ENV{ANDROID_ABI}" STREQUAL "")
    set(ANDROID_ABI "$ENV{ANDROID_ABI}" CACHE STRING "" FORCE)
  endif()
endif()

if(NOT ANDROID_PLATFORM)
  if(DEFINED ENV{ANDROID_PLATFORM} AND NOT "$ENV{ANDROID_PLATFORM}" STREQUAL "")
    set(ANDROID_PLATFORM "$ENV{ANDROID_PLATFORM}" CACHE STRING "" FORCE)
  endif()
endif()

if(NOT ANDROID_NDK_HOME)
  if(DEFINED ENV{ANDROID_NDK_HOME} AND NOT "$ENV{ANDROID_NDK_HOME}" STREQUAL "")
    set(ANDROID_NDK_HOME "$ENV{ANDROID_NDK_HOME}")
  endif()
endif()

if(NOT EXISTS "${ANDROID_NDK_HOME}/build/cmake/android.toolchain.cmake")
  message(FATAL_ERROR "找不到 NDK android.toolchain.cmake，请设置 ANDROID_NDK_HOME")
endif()

include("${ANDROID_NDK_HOME}/build/cmake/android.toolchain.cmake")
