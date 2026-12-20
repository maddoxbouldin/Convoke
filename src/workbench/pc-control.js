'use strict';

const { randomBytes, randomUUID } = require('node:crypto');

const approvalDuration = 5 * 60_000;
const actionLimit = 120;
const movementOnlyError = 'This approval covers pointer movement only. Stop Computer Use and ask the user to request normal PC Control for other actions.';

function createPcControl({ input, overlay, duration = approvalDuration, currentDisplay = () => null, onChange = () => {} }) {
  let current;
  let state = null;
  const stoppedTurns = new WeakSet();
  const preparedApps = new WeakMap();

  function identity({ sessionInfo, sessionSignal, desktopTurnSignal = sessionSignal } = {}) {
    if (sessionInfo?.desktopAllowed !== true || !sessionInfo.conversationId || !sessionInfo.runId ||
        !sessionInfo.agentId || !sessionInfo.callId || !sessionSignal) {
      throw new Error('Computer Use is available during local desktop turns.');
    }
    sessionSignal.throwIfAborted();
    desktopTurnSignal.throwIfAborted();
    if (stoppedTurns.has(desktopTurnSignal)) throw new Error('Computer Use was stopped for this turn.');
    return sessionSignal;
  }

  function finish(lease, reason, revoke = false) {
    if (current !== lease || lease.controller.signal.aborted) return;
    if (revoke) stoppedTurns.add(lease.turn);
    clearTimeout(lease.timer);
    lease.owner.removeEventListener('abort', lease.ended);
    lease.controller.abort(new Error(reason));
    overlay.hide();
    if (state?.active) publish(lease, false);
    if (!lease.busy) current = undefined;
  }

  function publish(lease, active) {
    state = { active, agentName: lease.agentName, modelName: lease.modelName, displayName: summary(lease.display).label,
      movements: lease.movements, minimized: lease.minimized };
    onChange(state);
  }

  function stop(reason = 'You stopped Computer Use.') {
    if (current) finish(current, reason, true);
  }

  function displayFor(id, displays = input.listDisplays()) {
    const primary = () => displays.find(item => item.primary);
    const display = id === 'current' ? displays.find(item => item.id === String(currentDisplay())) ?? primary()
      : id === 'primary' ? primary() : displays.find(item => item.id === id);
    if (!display) throw new Error('That display is unavailable. List displays and choose another.');
    return display;
  }

  function summary(display) {
    return { id: display.id, label: display.label || `Display ${display.id}`, width: display.width, height: display.height };
  }

  async function exclusive(lease, context, operation) {
    if (lease.busy) throw new Error('Another Computer Use action is still running.');
    const signal = AbortSignal.any([lease.controller.signal, lease.owner, context.signal].filter(Boolean));
    signal.throwIfAborted();
    lease.busy = true;
    try {
      const result = await operation(signal);
      signal.throwIfAborted();
      return result;
    } finally {
      lease.busy = false;
      if (lease.controller.signal.aborted && current === lease) {
        overlay.hide();
        current = undefined;
      }
    }
  }

  async function screenshot(lease, signal) {
    lease.frameId = null;
    const frame = await overlay.withCapture(() => input.capture({ signal, displayId: lease.display.id }), signal);
    signal.throwIfAborted();
    if (!Buffer.isBuffer(frame?.image) || !frame.image.length || frame.display?.id !== lease.display.id) {
      throw new Error('Could not capture the approved display.');
    }
    lease.display = { ...lease.display, ...frame.display };
    const { id, width, height, label } = lease.display;
    lease.frameId = randomBytes(8).toString('hex');
    return { image: frame.image, mimeType: frame.mimeType,
      text: `frameId: ${lease.frameId}\n${label || 'Display'} (${id}), ${width} × ${height} pixels. Use image-relative coordinates with (0, 0) at the top left.` };
  }

  async function dispatch(name, args, context) {
    const owner = identity(context);
    context.signal?.throwIfAborted();
    if (name === 'computer_displays') {
      const displays = input.listDisplays();
      const preferred = displays.length ? displayFor('current', displays).id : null;
      return displays.map(display => ({ ...summary(display), primary: Boolean(display.primary), current: display.id === preferred }));
    }
    if (name === 'computer_prepare') {
      if (current) throw new Error('An agent already has Computer Use. Wait for it to finish.');
      preparedApps.delete(owner);
      if (!args.application) return summary(displayFor(args.display));
      if (context.sessionInfo.desktopPointerOnly === true) throw new Error(movementOnlyError);
      if (!input.createWindowSession) throw new Error('Application targeting is unavailable on this device.');
      const windows = input.createWindowSession();
      const displays = input.listDisplays();
      const target = windows.resolveApplication({ application: args.application, displays, signal: context.signal ?? owner });
      const display = displayFor(target.displayId, displays);
      const token = randomUUID();
      preparedApps.set(owner, { application: args.application, display, token, target, windows });
      return { ...summary(display), application: { app: target.app, title: target.title, ...(target.dialogTitle && { dialogTitle: target.dialogTitle }) }, targetToken: token };
    }
    if (name === 'computer_start') {
      if (current) throw new Error('An agent already has Computer Use. Wait for it to finish.');
      const display = displayFor(args.display);
      const worker = context.sessionInfo.agentId !== 'lead';
      const pointerOnly = context.sessionInfo.desktopPointerOnly === true;
      const prepared = preparedApps.get(owner);
      preparedApps.delete(owner);
      if (args.application && (pointerOnly || !prepared || prepared.token !== args.targetToken || prepared.application !== args.application ||
          prepared.display.id !== display.id)) throw new Error('The application target changed. Request Computer Use again.');
      const lease = { owner, turn: context.desktopTurnSignal ?? owner, display, pointerOnly, allowsImages: !pointerOnly && context.supportsDesktopImages === true,
        agentName: worker ? context.sessionInfo.agentLabel || 'Sub-agent' : null, modelName: context.modelName || 'Convoke agent',
        controller: new AbortController(), actions: 0, movements: 0, minimized: 0 };
      lease.ended = () => finish(lease, 'The agent finished its turn.');
      lease.timer = setTimeout(() => finish(lease, 'Computer Use permission expired.'), duration);
      lease.timer.unref();
      current = lease;
      owner.addEventListener('abort', lease.ended, { once: true });
      try {
        return await exclusive(lease, context, async signal => {
          const application = args.application && await prepared.windows.activate({ id: prepared.target.id, display, signal });
          if (application && application.visible !== true) throw new Error('Windows did not restore the selected application. Open its window and retry Computer Use.');
          await overlay.show({ displayId: display.id, agentName: lease.agentName, modelName: lease.modelName, cursor: null });
          signal.throwIfAborted();
          publish(lease, true);
          const number = summary(display);
          return { display: number, coordinateSpace: 'image pixels from the top left', mode: pointerOnly ? 'pointer_only' : 'visual',
            ...(application && { application, ...(application.focused !== true && { focusNotice: 'Windows did not confirm focus. Inspect the approved display and select the named window before interacting with it.' }) }),
            message: pointerOnly ? 'Pointer movement only. Use the display dimensions for requested coordinates or a movement demonstration.'
              : lease.allowsImages ? 'For a visible UI task, call computer_screenshot now and inspect the image. Each computer_action requires the frameId from a fresh screenshot.'
                : 'This model cannot receive screenshots. Use the available direct window tools for window management.' };
        });
      } catch (error) {
        finish(lease, 'Computer Use could not start.');
        throw error;
      }
    }

    const lease = current;
    if (!lease || lease.owner !== owner) throw new Error('Start Computer Use and get permission before controlling this display.');
    if (name === 'computer_stop') {
      finish(lease, 'The agent stopped Computer Use.');
      return { stopped: true };
    }
    if (name === 'computer_screenshot') {
      if (lease.pointerOnly) throw new Error(movementOnlyError);
      if (!lease.allowsImages) throw new Error('This model cannot receive screenshots.');
      return exclusive(lease, context, signal => screenshot(lease, signal));
    }
    if (name === 'computer_windows' || name === 'computer_minimize_window' || name === 'computer_activate_window') {
      if (lease.pointerOnly) throw new Error(movementOnlyError);
      if (!input.createWindowSession) throw new Error('Direct window controls are unavailable on this device.');
      return exclusive(lease, context, async signal => {
        if (name === 'computer_windows') {
          lease.windows ??= input.createWindowSession();
          return lease.windows.list({ display: lease.display, signal });
        }
        if (!lease.windows) throw new Error('List the windows on this display before changing one.');
        useAction(lease);
        lease.frameId = null;
        const target = { id: args.windowId, display: lease.display, signal };
        if (name === 'computer_activate_window') return lease.windows.activate(target);
        const result = await lease.windows.minimize(target);
        signal.throwIfAborted();
        if (result.minimized !== true) throw new Error('The window could not be verified as minimized.');
        lease.minimized++;
        publish(lease, true);
        return result;
      });
    }
    if (name === 'computer_action') {
      return exclusive(lease, context, async signal => {
        if (lease.pointerOnly) {
          if (args.action?.type !== 'move') throw new Error(movementOnlyError);
        } else {
          if (!lease.allowsImages) throw new Error('This model cannot inspect the screen for mouse or keyboard input. Choose an image-capable model.');
          if (!lease.frameId || args.frameId !== lease.frameId) throw new Error('Call computer_screenshot, inspect the current image and pass its frameId with this action.');
        }
        useAction(lease);
        // Even a failed gesture can move the pointer or open a menu before it fails.
        lease.frameId = null;
        const onCursor = cursor => {
          if (!signal.aborted) overlay.update({ displayId: lease.display.id, cursor });
        };
        const result = await input.act({ action: args.action, display: lease.display, signal, onCursor });
        signal.throwIfAborted();
        if (result.cursor) onCursor(result.cursor);
        if (result.performed === 'move' && result.moved !== false) {
          lease.movements++;
          publish(lease, true);
        }
        const { cursor, ...outcome } = result;
        // act() verifies the final physical pixel. The overlay uses global DIPs,
        // but the model must get its original frame-relative coordinates back.
        return cursor && result.performed === 'move'
          ? { ...outcome, verifiedPosition: { x: args.action.x, y: args.action.y } } : outcome;
      });
    }
    throw new Error('Unknown Computer Use operation.');
  }

  function useAction(lease) {
    if (lease.actions >= actionLimit) throw new Error('This Computer Use session reached its input limit. Stop and request a new session to continue.');
    lease.actions++;
  }

  return { dispatch, stop, withCapture: overlay.withCapture, state: () => state, dispose() { stop('Convoke is closing.'); overlay.dispose(); } };
}

module.exports = { createPcControl };
