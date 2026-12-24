// The settings navigation, shared by the settings page and the command palette:
// what is stored on this device, then what belongs to the connected host.
import type { ComponentType } from 'react';
import { Bell, Bot, Info, Keyboard, KeyRound, Mic, Monitor, Network, Palette, SlidersHorizontal } from 'lucide-react';
import type { SettingsSection } from '@/domain/settingsSections';
import { t } from '@/lib/i18n';
import { DESKTOP } from '@/platform/desktop';
import { MOBILE } from '@/platform/runtime';
import { hasFeature, useApp } from '@/store/app';

export interface SectionInfo {
  key: SettingsSection;
  scope: 'device' | 'host';
  icon: ComponentType<{ className?: string }>;
  title: string;
  hint: string;
  /** What else people call its contents, for the command palette. */
  keywords: string;
}

const SECTIONS: SectionInfo[] = [
  { key: 'appearance', scope: 'device', icon: Palette, title: t('Appearance', '外观'), hint: t('Theme, colours and language', '主题、配色与语言'), keywords: 'theme dark light language terminal colours 深色 浅色 终端配色' },
  { key: 'input', scope: 'device', icon: Keyboard, title: t('Input & terminal', '输入与终端'), hint: t('Send key, shortcuts and clipboard', '发送键、快捷键与剪贴板'), keywords: 'enter shortcut copy OSC 52 换行 复制' },
  ...(MOBILE ? [] : [{ key: 'notifications', scope: 'device', icon: Bell, title: t('Notifications', '通知'), hint: t('When to show system notifications', '何时发送系统通知'), keywords: 'notify alert 提醒' } satisfies SectionInfo]),
  ...(DESKTOP ? [{ key: 'about', scope: 'device', icon: Info, title: t('About & updates', '关于与更新'), hint: t('Desktop version, updates and release notes', '桌面端版本、更新与发布说明'), keywords: 'version 版本' } satisfies SectionInfo] : []),
  { key: 'host', scope: 'host', icon: Monitor, title: t('Overview & updates', '概览与更新'), hint: t('Updates, restart, status and identity', '组件更新、重启、状态与身份'), keywords: 'service stop 服务 停止 version name icon connection address sign out 版本 名称 图标 连接地址 退出登录' },
  { key: 'suppliers', scope: 'host', icon: KeyRound, title: t('Suppliers', '供应商'), hint: t('OAuth accounts, API connections and usage queries', 'OAuth 账号、API 连接与用量查询'), keywords: 'oauth api key cc-switch provider usage 账号 用量' },
  { key: 'engines', scope: 'host', icon: Bot, title: t('Engines', '引擎'), hint: t('Claude Code, Codex and Antigravity: defaults and visibility', 'Claude Code、Codex、Antigravity 的默认值与显示'), keywords: 'claude code codex antigravity agy model effort permission sandbox statusline settings.json hide 模型 推理强度 权限 沙箱 状态栏 原生配置 隐藏' },
  { key: 'voice', scope: 'host', icon: Mic, title: t('Voice input', '语音输入'), hint: t('Microphone, models, hotwords and AI rewrite', '麦克风、模型、热词与 AI 润色'), keywords: 'speech asr hotwords 识别 快捷键' },
  { key: 'network', scope: 'host', icon: Network, title: t('Network & access', '网络与访问'), hint: t('Proxy and allowed web frontends', '网络代理与允许的网页前端'), keywords: 'proxy http socks origin cors 代理' },
  { key: 'advanced', scope: 'host', icon: SlidersHorizontal, title: t('Advanced', '高级'), hint: t('Uploads, host language, environment and start settings', '上传上限、宿主语言、环境变量与启动参数'), keywords: 'upload attachment env environment project terminal data directory 附件 项目终端 数据目录' },
];

/** The sections the connected host and this client have. */
export function useSettingsSections(): SectionInfo[] {
  const info = useApp(s => s.info);
  return SECTIONS.filter(s => s.key !== 'voice' || hasFeature(info, 'voice-input'));
}
