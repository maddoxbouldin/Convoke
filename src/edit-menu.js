function installEditMenu(owner, Menu) {
  owner.webContents.on('context-menu', (_event, { isEditable, editFlags, menuSourceType }) => {
    if (!isEditable) return;

    Menu.buildFromTemplate([
      { role: 'cut', accelerator: 'CommandOrControl+X', enabled: editFlags.canCut },
      { role: 'copy', accelerator: 'CommandOrControl+C', enabled: editFlags.canCopy },
      { role: 'paste', accelerator: 'CommandOrControl+V', enabled: editFlags.canPaste },
      { role: 'selectAll', accelerator: 'CommandOrControl+A', enabled: editFlags.canSelectAll },
    ]).popup({ window: owner, sourceType: menuSourceType });
  });
}

module.exports = { installEditMenu };
