'use strict';

// Keep image bytes out of the text transcript. The older desktop_view tool
// returns a JPEG buffer, while a computer session also provides coordinates.
function screenshotResult(name, value) {
  if (name === 'download_youtube' && Buffer.isBuffer(value?.image)) {
    return { mime: 'image/jpeg', base64: value.image.toString('base64'), name: 'Video frames.jpg', text: value.text };
  }
  if (name === 'desktop_view' && Buffer.isBuffer(value)) {
    return { mime: 'image/jpeg', base64: value.toString('base64'), name: 'Desktop.jpg' };
  }
  if (name === 'computer_screenshot' && Buffer.isBuffer(value?.image)) {
    return { mime: 'image/png', base64: value.image.toString('base64'), name: 'Display.png',
      text: typeof value.text === 'string' ? value.text.slice(0, 8192) : '' };
  }
}

module.exports = { screenshotResult };
