function installEditMenu(owner, Menu) {
  owner.webContents.on('context-menu', (_event, { isEditable, editFlags, selectionText, menuSourceType }) => {
    if (!isEditable) {
      // Highlighted text outside a field can be copied from the right-click menu too.
      if (!selectionText?.trim()) return;
      Menu.buildFromTemplate([{ role: 'copy', accelerator: 'CommandOrControl+C' }])
        .popup({ window: owner, sourceType: menuSourceType });
      return;
    }

    Menu.buildFromTemplate([
      { role: 'cut', accelerator: 'CommandOrControl+X', enabled: editFlags.canCut },
      { role: 'copy', accelerator: 'CommandOrControl+C', enabled: editFlags.canCopy },
      { role: 'paste', accelerator: 'CommandOrControl+V', enabled: editFlags.canPaste },
      { role: 'selectAll', accelerator: 'CommandOrControl+A', enabled: editFlags.canSelectAll },
    ]).popup({ window: owner, sourceType: menuSourceType });
  });
}

module.exports = { installEditMenu };
