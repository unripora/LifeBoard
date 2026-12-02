package com.lifeboard.shared.trend

/** 趋势页的时间跨度 */
enum class TrendRange(val label: String, val days: Int) {
    WEEK("本周", 7),
    MONTH("本月", 30),
}
