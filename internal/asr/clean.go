package asr

import (
	"regexp"
	"slices"
	"strings"
	"unicode"
)

// Clean tidies recognized speech with conservative rules: fillers, stutters,
// punctuation, the hotwords' spelling and spaces between Chinese and Latin
// text. It never changes words otherwise; the AI rewrite is a separate step.
func Clean(text, hotwords string) string {
	s := strings.TrimSpace(text)
	s = fillerRe.ReplaceAllString(s, "")
	// Twice: removing one leading filler can expose the next ("那个，就是，").
	for range 2 {
		s = leadFillerRe.ReplaceAllString(s, "$1")
	}
	s = collapseCharStutter(s)
	for range 2 {
		s = collapsePhraseStutter(s)
	}
	s = fullWidthPunct(s)
	s = dupPunctRe.ReplaceAllStringFunc(s, func(m string) string {
		r := []rune(m)
		for _, c := range r {
			if c == '。' || c == '！' || c == '？' {
				return string(c)
			}
		}
		return string(r[0])
	})
	s = leadPunctRe.ReplaceAllString(s, "")
	s = canonicalTerms(s, hotwords)
	s = cjkWordRe.ReplaceAllString(s, "$1 $2")
	s = wordCjkRe.ReplaceAllString(s, "$1 $2")
	return strings.TrimSpace(s)
}

const cjkClass = `\x{3400}-\x{9fff}\x{f900}-\x{faff}`

var (
	// Pure fillers, wherever they are, with the pause after them.
	fillerRe = regexp.MustCompile(`(?:嗯+|呃+|嗯哼)[，,、。.！!？?\s]*`)
	// Fillers only at the start of a sentence and before a pause ("额度" and
	// "那个文件" stay).
	leadFillerRe = regexp.MustCompile(`(^|[。！？.!?，,]\s*)(?:额+|唔+|啊+|哦+|噢+|那个|这个|就是说|就是)[，,、\s]+`)
	dupPunctRe   = regexp.MustCompile(`[，、；：。！？][，、；：。！？]+`)
	leadPunctRe  = regexp.MustCompile(`^[\s，。！？、；：,.!?;:]+`)
	cjkWordRe    = regexp.MustCompile(`([` + cjkClass + `])([A-Za-z0-9])`)
	wordCjkRe    = regexp.MustCompile(`([A-Za-z0-9%])([` + cjkClass + `])`)
)

func isCJK(r rune) bool { return r >= 0x3400 && r <= 0x9fff || r >= 0xf900 && r <= 0xfaff }

// collapseCharStutter: 我我我 → 我; four or more is usually a doubled word said
// twice, so 谢谢谢谢 → 谢谢.
func collapseCharStutter(s string) string {
	r := []rune(s)
	var b strings.Builder
	for i := 0; i < len(r); {
		j := i + 1
		for j < len(r) && r[j] == r[i] {
			j++
		}
		n := j - i
		if isCJK(r[i]) && n >= 3 {
			n = 1 + min(1, n-3)
		}
		for range n {
			b.WriteRune(r[i])
		}
		i = j
	}
	return b.String()
}

// collapsePhraseStutter: 我想，我想要 → 我想要 (a phrase repeated after a pause
// and continued).
func collapsePhraseStutter(s string) string {
	r := []rune(s)
	var out []rune
	for i := 0; i < len(r); {
		skipped := false
		for n := 4; n >= 1; n-- {
			if i+n >= len(r) || !allCJK(r[i:i+n]) || !strings.ContainsRune("，,、", r[i+n]) {
				continue
			}
			k := i + n + 1
			for k < len(r) && r[k] == ' ' {
				k++
			}
			if k+n < len(r) && slices.Equal(r[i:i+n], r[k:k+n]) && isCJK(r[k+n]) {
				i = k
				skipped = true
				break
			}
		}
		if !skipped {
			out = append(out, r[i])
			i++
		}
	}
	return string(out)
}

func allCJK(r []rune) bool {
	for _, c := range r {
		if !isCJK(c) {
			return false
		}
	}
	return true
}

var halfToFull = map[rune]rune{',': '，', '?': '？', '!': '！', ':': '：', ';': '；'}

// fullWidthPunct turns ASCII punctuation next to Chinese into full width;
// "3.5" and "a, b" stay.
func fullWidthPunct(s string) string {
	r := []rune(s)
	for i, c := range r {
		full, ok := halfToFull[c]
		if c == '.' {
			full, ok = '。', true
		}
		if !ok {
			continue
		}
		cjkPrev := i > 0 && isCJK(r[i-1])
		cjkNext := i+1 < len(r) && isCJK(r[i+1])
		if c == '.' {
			if cjkPrev && (i+1 == len(r) || r[i+1] == ' ' || cjkNext) {
				r[i] = full
			}
			continue
		}
		if cjkPrev || cjkNext {
			r[i] = full
		}
	}
	return string(r)
}

// canonicalTerms writes hotwords the way the list does: "claude code" and
// "CLAUDE CODE" become "Claude Code". Only whole words match.
func canonicalTerms(s, hotwords string) string {
	terms := strings.Split(hotwords, ",")
	slices.SortFunc(terms, func(a, b string) int { return len(b) - len(a) })
	for _, term := range terms {
		term = strings.TrimSpace(term)
		if term == "" || !strings.ContainsFunc(term, isASCIILetter) {
			continue
		}
		parts := strings.Fields(term)
		for i, p := range parts {
			parts[i] = regexp.QuoteMeta(p)
		}
		re, err := regexp.Compile(`(?i)` + strings.Join(parts, `\s*`))
		if err != nil {
			continue
		}
		var b strings.Builder
		last := 0
		for _, m := range re.FindAllStringIndex(s, -1) {
			if wordByte(s, m[0]-1) || wordByte(s, m[1]) {
				continue
			}
			b.WriteString(s[last:m[0]])
			b.WriteString(term)
			last = m[1]
		}
		b.WriteString(s[last:])
		s = b.String()
	}
	return s
}

func isASCIILetter(r rune) bool { return r < 128 && unicode.IsLetter(r) }

func wordByte(s string, i int) bool {
	if i < 0 || i >= len(s) {
		return false
	}
	c := s[i]
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
}
