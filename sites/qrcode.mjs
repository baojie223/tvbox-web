import { Buffer } from 'node:buffer';
import qr from 'qrcode/lib/core/qrcode.js';
import svg from 'qrcode/lib/renderer/svg-tag.js';

export default {
  async toDataURL(text, options) {
    const image = svg.render(qr.create(text, options), options);
    return 'data:image/svg+xml;base64,' + Buffer.from(image).toString('base64');
  },
};
