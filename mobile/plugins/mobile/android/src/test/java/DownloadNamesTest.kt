package io.github.huanfeng.ccremote.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DownloadNamesTest {
    @Test fun keepsOrdinaryNames() {
        for (name in listOf("app-release.apk", "报告 (1).pdf", "a.tar.gz", "README")) assertEquals(name, DownloadNames.safe(name))
    }

    @Test fun replacesWhatStorageRefuses() {
        assertEquals("a_b_c.txt", DownloadNames.safe("a:b?c.txt"))
        assertEquals("_etc_x", DownloadNames.safe("../etc/x").trimStart('.'))
        assertEquals("env", DownloadNames.safe(".env"))
        assertEquals("download", DownloadNames.safe(" .. "))
    }

    @Test fun shortensLongNamesAndKeepsTheExtension() {
        for (name in listOf("长".repeat(200) + ".apk", "😀".repeat(100) + ".apk")) {
            val short = DownloadNames.safe(name)
            assertTrue(short.toByteArray().size <= 200 && short.endsWith(".apk"))
            assertTrue(!short.dropLast(4).last().isHighSurrogate())
        }
    }
}
