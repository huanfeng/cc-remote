package claude

import "testing"

func TestCleanTitle(t *testing.T) {
	for in, want := range map[string]string{
		"\"登录失败排查\"\n解释":      "登录失败排查",
		"  Fix login bug.  ": "Fix login bug",
		"\n\n`title`！":       "title",
		"":                   "",
	} {
		if got := cleanTitle(in, 60); got != want {
			t.Errorf("cleanTitle(%q) = %q, want %q", in, got, want)
		}
	}
	if got := TitleFromText("一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三"); len([]rune(got)) != 40 {
		t.Errorf("not shortened: %d", len([]rune(got)))
	}
}
