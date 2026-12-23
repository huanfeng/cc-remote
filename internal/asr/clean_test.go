package asr

import "testing"

func TestClean(t *testing.T) {
	hot := "Claude Code,GitHub,pnpm,React"
	for _, c := range []struct{ in, want string }{
		// fillers
		{"嗯，帮我看一下这个报错。", "帮我看一下这个报错。"},
		{"呃呃我想改一下", "我想改一下"},
		{"那个，就是，把这个函数删掉", "把这个函数删掉"},
		{"好的。额，再看下一个", "好的。再看下一个"},
		// words that only look like fillers
		{"额度用完了，那个文件也不见了", "额度用完了，那个文件也不见了"},
		{"这个函数就是入口", "这个函数就是入口"},
		// stutters
		{"我我我想说", "我想说"},
		{"谢谢谢谢", "谢谢"},
		{"我想，我想要重构", "我想要重构"},
		{"研究研究这个问题，试试看", "研究研究这个问题，试试看"},
		// punctuation and spacing
		{"用React写,然后提交?", "用 React 写，然后提交？"},
		{"，，开始吧，。", "开始吧。"},
		{"真的吗？。", "真的吗？"},
		{"版本是3.5吗", "版本是 3.5 吗"},
		{"占用50%左右", "占用 50% 左右"},
		{"React, Vue and Go", "React, Vue and Go"},
		// hotword spelling
		{"打开claude code然后用PNPM安装", "打开 Claude Code 然后用 pnpm 安装"},
		{"推到github上", "推到 GitHub 上"},
		{"pnpmx不是热词", "pnpmx 不是热词"},
		{"", ""},
	} {
		if got := Clean(c.in, hot); got != c.want {
			t.Errorf("Clean(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}
