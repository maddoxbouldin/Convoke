function installEditMenu(owner, Menu, imageMenu) {
  owner.webContents.on('context-menu', (_event, params) => {
    const { isEditable, editFlags, selectionText, menuSourceType } = params;
    if (!isEditable) {
      if (imageMenu?.(params)) return;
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
