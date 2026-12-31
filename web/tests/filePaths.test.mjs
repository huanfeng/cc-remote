import { test } from 'node:test';
import assert from 'node:assert/strict';
import { absoluteDirs, dirname, fileKind, headingSlug, hostDirectoryCrumbs, hostDirectoryParent, languageOf, parseFileHref, pathInCode, rehypeHostImages, relativeTarget, remarkFilePaths, splitCodePaths, splitPaths } from '../src/domain/filePaths.ts';

const paths = text => splitPaths(text).filter(item => typeof item !== 'string').map(item => item.line ? `${item.path}@${item.line}` : item.path);

test('paths in prose, with line numbers and next to Chinese text', () => {
  assert.deepEqual(paths('只有一个文件 docs/design/plugin-hook-channel.md（184 行），没有推送'), ['docs/design/plugin-hook-channel.md']);
  assert.deepEqual(paths('see cmd/cc-remote/listeners.go:243-264 and internal\\server\\files.go:12:5.'), ['cmd/cc-remote/listeners.go@243', 'internal\\server\\files.go@12']);
  assert.deepEqual(paths('在docs/a.md里和/home/me/app/main.go，还有 C:\\work\\shot.png'), ['docs/a.md', '/home/me/app/main.go', 'C:\\work\\shot.png']);
  assert.deepEqual(paths('打开 README.md 和 ./x/y.ts#L4'), ['README.md', './x/y.ts@4']);
});

test('things that are not files stay text', () => {
  assert.deepEqual(paths('Node.js, example.com, v0.10.0, e.g. and/or 1.5/2.0 and https://x.com/a/b.md'), []);
  const segments = splitPaths('a docs/x.md b');
  assert.equal(segments.map(item => typeof item === 'string' ? item : item.text).join(''), 'a docs/x.md b');
});

test('paths in code boxes', () => {
  const code = (text, language) => {
    const parts = splitCodePaths(text, language);
    assert.equal(parts.map(item => typeof item === 'string' ? item : item.text).join(''), text);
    return parts.filter(item => typeof item !== 'string').map(item => item.line ? `${item.path}@${item.line}` : item.path);
  };
  assert.deepEqual(code('/home/me/工作/输出.apk\nC:\\构建\\app.exe'), ['/home/me/工作/输出.apk', 'C:\\构建\\app.exe']);
  assert.deepEqual(code('产物：/home/me/app/a.zip，大小 3 MB\nout="dist/b.tar.gz"'), ['/home/me/app/a.zip', 'dist/b.tar.gz']);
  assert.deepEqual(code('adb install ./out/app.apk && cat README.md', 'bash'), ['./out/app.apk']);
  assert.deepEqual(code("import x from './x.ts'; open('/home/me/a.go:3')", 'ts'), ['/home/me/a.go@3']);
  assert.deepEqual(code('curl https://x.com/a/b.zip\n//cdn/x.js \\\\host\\share\\a.md'), []);
});

test('inline code holding a path', () => {
  assert.deepEqual(pathInCode('docs/设计/总览.md:3'), { path: 'docs/设计/总览.md', line: 3 });
  assert.deepEqual(pathInCode('main.go'), undefined);
  assert.deepEqual(pathInCode('web/src/App.tsx'), { path: 'web/src/App.tsx', line: undefined });
  assert.equal(pathInCode('git log -1'), undefined);
  assert.equal(pathInCode('a.b()'), undefined);
});

test('absolute directories a message names', () => {
  assert.deepEqual(absoluteDirs('worktree 在 /home/me/develop/windinput/wt-plugin/WindInput\n提交：3a4a32c3'), ['/home/me/develop/windinput/wt-plugin/WindInput']);
  assert.deepEqual(absoluteDirs('see https://example.com/a/b'), []);
  assert.deepEqual(absoluteDirs('D:\\work\\app\\ and /srv/x.'), ['D:\\work\\app', '/srv/x']);
});

test('relative link targets in a document', () => {
  assert.deepEqual(relativeTarget('../img/a%20b.png'), { path: '../img/a b.png', line: undefined });
  assert.deepEqual(relativeTarget('other.md#L7'), { path: 'other.md', line: 7 });
  assert.equal(relativeTarget('https://x.com/a.md'), undefined);
  assert.equal(relativeTarget('#section'), undefined);
  assert.equal(relativeTarget('mailto:a@b.c'), undefined);
  assert.deepEqual(relativeTarget('C:/a/b.md'), { path: 'C:/a/b.md', line: undefined });
});

test('file: URLs name host files', () => {
  assert.deepEqual(relativeTarget('file:///C:/app/main.gd#L148-L258'), { path: 'C:/app/main.gd', line: 148 });
  assert.deepEqual(relativeTarget('file:///home/me/a%20b.md'), { path: '/home/me/a b.md', line: undefined });
  assert.deepEqual(relativeTarget('file://localhost/home/me/a.md'), { path: '/home/me/a.md', line: undefined });
  assert.deepEqual(relativeTarget('file://C:/app/a.md'), { path: 'C:/app/a.md', line: undefined });
  assert.deepEqual(relativeTarget('C:%5Capp%5Ca.md'), { path: 'C:\\app\\a.md', line: undefined });
  for (const href of ['file://evil/share/a.png', 'file:////evil/share/a.png', 'file:///%5C%5Cevil/a.png', '%5C%5Cevil%5Ca.png', 'file:///%3F%3F/UNC/evil/share/a.png', '%5C%3F%3F%5CUNC%5Cevil%5Ca.png'])
    assert.equal(relativeTarget(href), undefined, href);
});

test('kinds, languages and directories', () => {
  assert.equal(fileKind('a/B.MD'), 'markdown');
  assert.equal(fileKind('x.png'), 'image');
  assert.equal(fileKind('x.svg'), 'svg');
  assert.equal(fileKind('x.go'), 'text');
  assert.equal(languageOf('x.tsx'), 'typescript');
  assert.equal(languageOf('Makefile'), 'makefile');
  assert.equal(languageOf('notes.txt'), '');
  assert.equal(dirname('/a/b/c.md'), '/a/b');
  assert.equal(dirname('C:\\a\\c.md'), 'C:\\a');
  assert.equal(dirname('/c.md'), '/');
  assert.equal(dirname('C:\\c.md'), 'C:\\');
  assert.equal(dirname('C:/c.md'), 'C:/');
  assert.equal(dirname('C:\\'), 'C:\\');
});

test('host folder navigation stops at the filesystem root and accepts local absolute paths', () => {
  assert.equal(hostDirectoryParent('/home/me/project/'), '/home/me');
  assert.equal(hostDirectoryParent('/project'), '/');
  assert.equal(hostDirectoryParent(String.raw`/work/folder\name`), '/work');
  assert.equal(hostDirectoryParent('/'), undefined);
  assert.equal(hostDirectoryParent('D:\\work\\project\\'), 'D:\\work');
  assert.equal(hostDirectoryParent('D:/project'), 'D:/');
  assert.equal(hostDirectoryParent('D:\\'), undefined);
  assert.equal(hostDirectoryParent('D:/'), undefined);
  assert.equal(hostDirectoryParent('project'), undefined);
  assert.equal(hostDirectoryParent(String.raw`\\server\share\project`), undefined);
});

test('UNC shares are never file links', () => {
  assert.deepEqual(paths('see \\\\evil\\share\\a.png and //evil/share/b.md'), []);
  assert.equal(relativeTarget('\\\\evil\\share\\a.png'), undefined);
  assert.equal(relativeTarget('//evil/share/a.png'), undefined);
  assert.equal(pathInCode('\\\\evil\\share\\a.md'), undefined);
});

test('host breadcrumbs retain clickable absolute paths on POSIX and Windows', () => {
  assert.deepEqual(hostDirectoryCrumbs('/work/a b'), [
    { path: '/', label: '/' }, { path: '/work', label: 'work' }, { path: '/work/a b', label: 'a b' },
  ]);
  assert.deepEqual(hostDirectoryCrumbs(String.raw`D:\work\project`), [
    { path: 'D:/', label: 'D:/' }, { path: 'D:/work', label: 'work' }, { path: 'D:/work/project', label: 'project' },
  ]);
  assert.deepEqual(hostDirectoryCrumbs(String.raw`/work/a\b`).at(-1), { path: String.raw`/work/a\b`, label: String.raw`a\b` });
  assert.deepEqual(hostDirectoryCrumbs('//server/share'), []);
});

test('long runs of path characters are scanned in linear time', () => {
  for (const text of ['é.'.repeat(20000), 'éa/'.repeat(20000), 'é'.repeat(20000), 'a.'.repeat(20000)]) {
    const start = performance.now();
    splitPaths(text); splitCodePaths(text); absoluteDirs(text);
    assert.ok(performance.now() - start < 200, `${text.slice(0, 6)}… took ${Math.round(performance.now() - start)} ms`);
  }
});

test('pdf kind and heading anchors', () => {
  assert.equal(fileKind('a/b.PDF'), 'pdf');
  assert.equal(headingSlug('## 安装 Setup!'.replace(/^#+ /, '')), '安装-setup');
  assert.equal(headingSlug('API (v2)'), 'api-v2');
});

test('the remark pass turns paths into file links, and leaves links alone', () => {
  const tree = { type: 'root', children: [{ type: 'paragraph', children: [
    { type: 'text', value: '见 docs/a.md:3 和 ' }, { type: 'inlineCode', value: 'web/src/设计.md' },
    { type: 'link', url: 'https://x', children: [{ type: 'text', value: 'docs/b.md' }] },
  ] }] };
  remarkFilePaths()(tree);
  const nodes = tree.children[0].children;
  assert.deepEqual(nodes.map(node => node.type), ['text', 'link', 'text', 'link', 'link']);
  assert.deepEqual(parseFileHref(nodes[1].url), { path: 'docs/a.md', line: 3 });
  assert.equal(nodes[3].children[0].type, 'inlineCode');
  assert.deepEqual(parseFileHref(nodes[3].url), { path: 'web/src/设计.md', line: undefined });
  assert.equal(nodes[4].children[0].value, 'docs/b.md');
  assert.equal(parseFileHref('https://x'), undefined);
});

test('the rehype pass preserves host image paths for the file viewer', () => {
  const image = src => ({ tagName: 'img', properties: { src } });
  const relative = image('../docs/a%20b.png');
  const absolute = image('C:/work/example.png');
  const other = ['https://example.com/a.png', '//example.com/a.png', 'data:image/png;base64,xxx'].map(image);
  const linked = { tagName: 'a', properties: { href: 'https://example.com/' }, children: [relative] };
  rehypeHostImages()({ children: [linked, absolute, ...other] });
  assert.equal(parseFileHref(relative.properties.src)?.path, '../docs/a b.png');
  assert.equal(parseFileHref(absolute.properties.src)?.path, 'C:/work/example.png');
  assert.equal(linked.properties.href, 'https://example.com/');
  assert.deepEqual(other.map(node => node.properties.src), ['https://example.com/a.png', '//example.com/a.png', 'data:image/png;base64,xxx']);
});

test('an inline code span that is only a web address becomes a web link', () => {
  const code = value => ({ type: 'inlineCode', value });
  const tree = { type: 'root', children: [{ type: 'paragraph', children: [
    code('http://192.168.9.30:5174/'), code(' https://example.com/a?b=1 '), code('curl http://x.test/'), code('http://'),
    { type: 'link', url: 'https://x.test/', children: [code('https://x.test/')] },
  ] }] };
  remarkFilePaths()(tree);
  const nodes = tree.children[0].children;
  assert.deepEqual(nodes.map(node => node.type), ['link', 'link', 'inlineCode', 'inlineCode', 'link']);
  assert.equal(nodes[0].url, 'http://192.168.9.30:5174/');
  assert.equal(nodes[0].children[0].type, 'inlineCode');
  assert.equal(nodes[1].url, 'https://example.com/a?b=1');
  assert.equal(nodes[4].children[0].type, 'inlineCode', 'an existing link is not wrapped again');
});
