import type { MenuItemConstructorOptions } from 'electron';

export type DesktopMenuAction =
  | 'open-settings'
  | 'toggle-command-palette'
  | 'toggle-sidebar';

export interface DesktopMenuOptions {
  platform?: NodeJS.Platform;
  appName?: string;
  onAction: (action: DesktopMenuAction) => void;
}

/**
 * Builds the native localized Chinese desktop application menu template.
 * Keeps standard OS Edit roles (`undo`, `redo`, `cut`, `copy`, `paste`, `selectAll`)
 * so macOS packaged builds retain 100% native ⌘Z / ⌘X / ⌘C / ⌘V / ⌘A behavior.
 */
export function buildDesktopMenuTemplate(
  options: DesktopMenuOptions,
): MenuItemConstructorOptions[] {
  const platform = options.platform ?? process.platform;
  const appName = options.appName?.trim() || 'Tina';
  const { onAction } = options;

  const editMenu: MenuItemConstructorOptions = {
    label: '编辑',
    submenu: [
      { label: '撤销', role: 'undo' },
      { label: '重做', role: 'redo' },
      { type: 'separator' },
      { label: '剪切', role: 'cut' },
      { label: '复制', role: 'copy' },
      { label: '粘贴', role: 'paste' },
      { label: '全选', role: 'selectAll' },
    ],
  };

  const viewMenu: MenuItemConstructorOptions = {
    label: '视图',
    submenu: [
      {
        label: '切换侧边栏',
        accelerator: 'CommandOrControl+\\',
        click: () => onAction('toggle-sidebar'),
      },
      {
        label: '命令面板',
        accelerator: 'CommandOrControl+K',
        click: () => onAction('toggle-command-palette'),
      },
      { type: 'separator' },
      { label: '实际大小', role: 'resetZoom' },
      { label: '放大', role: 'zoomIn' },
      { label: '缩小', role: 'zoomOut' },
      { type: 'separator' },
      { label: '开发者工具', role: 'toggleDevTools' },
    ],
  };

  if (platform === 'darwin') {
    const appMenu: MenuItemConstructorOptions = {
      label: appName,
      submenu: [
        { label: `关于 ${appName}`, role: 'about' },
        { type: 'separator' },
        {
          label: '设置…',
          accelerator: 'CommandOrControl+,',
          click: () => onAction('open-settings'),
        },
        { type: 'separator' },
        { label: `隐藏 ${appName}`, role: 'hide', accelerator: 'Command+H' },
        { label: '隐藏其他', role: 'hideOthers' },
        { label: '全部显示', role: 'unhide' },
        { type: 'separator' },
        { label: `退出 ${appName}`, role: 'quit', accelerator: 'Command+Q' },
      ],
    };

    const windowMenu: MenuItemConstructorOptions = {
      label: '窗口',
      role: 'windowMenu',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '缩放', role: 'zoom' },
        { type: 'separator' },
        { label: '关闭', role: 'close' },
      ],
    };

    return [appMenu, editMenu, viewMenu, windowMenu];
  }

  const fileMenu: MenuItemConstructorOptions = {
    label: '文件',
    submenu: [
      {
        label: '设置…',
        accelerator: 'CommandOrControl+,',
        click: () => onAction('open-settings'),
      },
      { type: 'separator' },
      { label: `退出 ${appName}`, role: 'quit' },
    ],
  };

  const windowMenu: MenuItemConstructorOptions = {
    label: '窗口',
    submenu: [
      { label: '最小化', role: 'minimize' },
      { label: '关闭', role: 'close' },
    ],
  };

  return [fileMenu, editMenu, viewMenu, windowMenu];
}
