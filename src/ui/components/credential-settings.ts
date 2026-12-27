import { Setting } from 'obsidian';
import CloudSyncPlugin from '@main';

export function createCredentialSettings(container: HTMLElement, plugin: CloudSyncPlugin, display: () => Promise<void>, standalone = true) {
  const manager = plugin.settingsManager;
  if (!manager) return;
  const store = manager.credentials;
  const section = standalone ? container.createDiv('cloud-sync-settings') : container.createDiv('cs-credential-settings');
  const heading = new Setting(section).setName('本地凭据保护').setHeading();
  heading.nameEl.createSpan({ cls: 'cs-badge', text: store.locked ? '已锁定' : store.protected ? '已解锁' : '未启用加密' });
  if (store.protected && !store.locked) {
    new Setting(section).setName('锁定凭据').setDesc('锁定后暂停全部同步，重新输入保护口令后恢复。')
      .addButton(button => button.setButtonText('锁定').onClick(async () => {
        button.setDisabled(true);
        try { await manager.changeCredentialProtection('lock'); await display(); }
        catch (error) { plugin.notificationManager.show('credential-error', error.message); }
        finally { button.setDisabled(false); }
      }));
    const change = section.createEl('details', { cls: 'cs-disclosure' });
    change.createEl('summary', { text: '修改保护口令' });
    let current = '', next = '', repeat = '';
    const input = (label: string, update: (value: string) => void) => new Setting(change).setName(label)
      .addText(text => { text.inputEl.type = 'password'; text.onChange(update); });
    input('当前口令', value => { current = value; });
    input('新口令', value => { next = value; });
    input('确认新口令', value => { repeat = value; });
    new Setting(change).addButton(button => button.setButtonText('修改口令').setCta().onClick(async () => {
      if (next !== repeat) { plugin.notificationManager.show('credential-error', '两次输入的新口令不一致'); return; }
      button.setDisabled(true);
      try { await manager.changeCredentialProtection('change', current, next); current = next = repeat = ''; await display(); }
      catch (error) { plugin.notificationManager.show('credential-error', error.message); }
      finally { button.setDisabled(false); }
    }));
  } else {
    let passphrase = '', repeated = '';
    new Setting(section).setName(store.locked ? '解锁口令' : '保护口令')
      .setDesc(store.locked ? '所有凭据均已加密，必须解锁才能同步或编辑设置。' : '可选：使用独立口令加密本设备的 Token、密码及文件加密密钥。至少 16 个字符，重启后需要解锁。')
      .addText(text => { text.inputEl.type = 'password'; text.setPlaceholder('输入保护口令').onChange(value => { passphrase = value; }); });
    if (!store.locked) new Setting(section).setName('确认保护口令').setDesc('遗忘口令无法恢复凭据，请妥善备份。')
      .addText(text => { text.inputEl.type = 'password'; text.setPlaceholder('再次输入口令').onChange(value => { repeated = value; }); });
    new Setting(section).addButton(button => button.setButtonText(store.locked ? '解锁' : '启用保护').setCta().onClick(async () => {
      if (!store.locked && passphrase !== repeated) {
        plugin.notificationManager.show('credential-error', '两次输入的口令不一致');
        return;
      }
      button.setDisabled(true);
      try {
        await manager.changeCredentialProtection(store.locked ? 'unlock' : 'protect', passphrase);
        passphrase = repeated = '';
        await display();
      } catch (error) { plugin.notificationManager.show('credential-error', error.message); }
      finally { button.setDisabled(false); }
    }));
  }
  if (store.protected) {
    const reset = section.createEl('details', { cls: 'cs-disclosure' });
    reset.createEl('summary', { text: '忘记保护口令 / 重置凭据' });
    let confirmed = false;
    const row = new Setting(reset).setName('清除本地凭据').setDesc('不可恢复。清除所有云盘凭据和文件加密密钥，并关闭自动同步；不删除笔记、云盘文件或同步记录。');
    row.addToggle(toggle => toggle.setValue(false).onChange(value => { confirmed = value; button.setDisabled(!value); }));
    let button: import('obsidian').ButtonComponent;
    row.addButton(control => {
      button = control.setButtonText('清除凭据').setDisabled(true).onClick(async () => {
        if (!confirmed) return;
        button.setDisabled(true);
        try { await manager.changeCredentialProtection('reset'); await display(); }
        catch (error) { plugin.notificationManager.show('credential-error', error.message); button.setDisabled(false); }
      });
    });
  }
}
