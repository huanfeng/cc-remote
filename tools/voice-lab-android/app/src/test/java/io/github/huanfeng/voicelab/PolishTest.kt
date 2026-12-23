package io.github.huanfeng.voicelab

import org.junit.Assert.assertEquals
import org.junit.Test

class PolishTest {
    private val hot = "Claude Code,GitHub,pnpm,React"

    private fun check(input: String, want: String) = assertEquals(input, want, Polish.clean(input, hot))

    @Test fun dropsFillers() {
        check("嗯，帮我看一下这个报错。", "帮我看一下这个报错。")
        check("呃呃我想改一下", "我想改一下")
        check("那个，就是，把这个函数删掉", "把这个函数删掉")
        check("好的。额，再看下一个", "好的。再看下一个")
    }

    @Test fun keepsWordsThatOnlyLookLikeFillers() {
        check("额度用完了，那个文件也不见了", "额度用完了，那个文件也不见了")
        check("这个函数就是入口", "这个函数就是入口")
    }

    @Test fun collapsesStutters() {
        check("我我我想说", "我想说")
        check("谢谢谢谢", "谢谢")
        check("我想，我想要重构", "我想要重构")
        check("研究研究这个问题，试试看", "研究研究这个问题，试试看")
    }

    @Test fun fixesPunctuationAndSpacing() {
        check("用React写,然后提交?", "用 React 写，然后提交？")
        check("，，开始吧，。", "开始吧。")
        check("版本是3.5吗", "版本是 3.5 吗")
        check("占用50%左右", "占用 50% 左右")
    }

    @Test fun usesHotwordSpelling() {
        check("打开claude code然后用PNPM安装", "打开 Claude Code 然后用 pnpm 安装")
        check("推到github上", "推到 GitHub 上")
        check("pnpmx不是热词", "pnpmx 不是热词")
    }
}
