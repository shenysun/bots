import { describe, expect, it, vi, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { renderMarkdown } from '../src/utils/renderMarkdown.js';
import MarkdownContent from '../src/components/MarkdownContent.vue';

describe('renderMarkdown', () => {
  it('renders headings, bold, lists, tables, horizontal rules, and inline code', () => {
    const source = [
      '# 一级标题',
      '',
      '### 1. 信息类',
      '',
      '- 联网 **搜索** 最新资讯，使用 `curl` 验证',
      '- 支持 *斜体* 与 ~~删除线~~',
      '',
      '---',
      '',
      '| 名称 | 延迟 |',
      '| --- | ---: |',
      '| Node | 12ms |',
    ].join('\n');

    const html = renderMarkdown(source);

    expect(html).toContain('<h1>一级标题</h1>');
    expect(html).toContain('<h3>1. 信息类</h3>');
    expect(html).toContain('<strong>搜索</strong>');
    expect(html).toContain('<code>curl</code>');
    expect(html).toContain('<em>斜体</em>');
    expect(html).toContain('<s>删除线</s>');
    expect(html).toContain('<hr>');
    expect(html).toContain('<div class="md-table-wrap"><table>');
    expect(html).toContain('<td>Node</td>');
    expect(html).toContain('>12ms</td>');
    expect(html).not.toContain('### 1.');
    expect(html).not.toContain('**搜索**');
  });

  it('wraps fenced code blocks with language header and copy button', () => {
    const source = '```ts\nconst answer = 42;\n```';
    const html = renderMarkdown(source);

    expect(html).toContain('class="md-code-block"');
    expect(html).toContain('class="md-code-lang"');
    expect(html).toContain('>ts<');
    expect(html).toContain('data-copy-code');
    expect(html).toContain('const answer = 42;');
  });

  it('sanitizes raw HTML, script tags, event handlers, and javascript: links', () => {
    const source = [
      '<script>window.__xss = 1;</script>',
      '<img src=x onerror="alert(1)">',
      '[click me](javascript:alert(1))',
      '[safe](https://example.com/docs)',
    ].join('\n\n');

    const wrapper = mount(MarkdownContent, {
      props: { content: source },
    });

    expect(wrapper.find('script').exists()).toBe(false);
    expect(wrapper.find('img').exists()).toBe(false);
    const links = wrapper.findAll('a');
    expect(links).toHaveLength(1);
    expect(links[0]!.attributes('href')).toBe('https://example.com/docs');
    expect(links[0]!.attributes('target')).toBe('_blank');
    expect(links[0]!.attributes('rel')).toBe('noopener noreferrer');
  });

  it('closes unclosed fenced code blocks gracefully while streaming', () => {
    const partial = '准备执行：\n\n```bash\npnpm test\necho done';
    const html = renderMarkdown(partial, { streaming: true });

    expect(html).toContain('class="md-code-block"');
    expect(html).toContain('>bash<');
    expect(html).toContain('pnpm test');
    expect(html).not.toContain('```bash');
  });

  it('preserves trailing spaces while streaming plain paragraphs', () => {
    const wrapper = mount(MarkdownContent, {
      props: { content: 'Alpha ', streaming: true },
    });

    expect(wrapper.element.textContent).toBe('Alpha ');
  });

  it('preserves exact textContent for plain single-line text without trailing newline', () => {
    const wrapper = mount(MarkdownContent, {
      props: { content: 'Three, five' },
    });

    expect(wrapper.element.textContent).toBe('Three, five');
  });
});

describe('MarkdownContent component', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('copies fenced code block text on copy button click and resets label', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const wrapper = mount(MarkdownContent, {
      props: {
        content: '```js\nconsole.info("ok");\n```',
      },
    });

    const copyBtn = wrapper.find('[data-copy-code]');
    expect(copyBtn.exists()).toBe(true);

    await copyBtn.trigger('click');
    await Promise.resolve();

    expect(writeText).toHaveBeenCalledWith('console.info("ok");\n');
    expect(copyBtn.attributes('data-copied')).toBe('true');

    vi.advanceTimersByTime(2000);
    expect(copyBtn.attributes('data-copied')).toBeUndefined();
  });

  it('adds streaming class when streaming prop is true without altering textContent', () => {
    const wrapper = mount(MarkdownContent, {
      props: {
        content: 'Hello **world**',
        streaming: true,
      },
    });

    expect(wrapper.classes()).toContain('md-prose--streaming');
    expect(wrapper.element.textContent).toBe('Hello world');
  });
});
