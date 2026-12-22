import { onTestFinished, vi } from 'vitest';

// Exercise capability rendering without invoking a device.
export function passkeyBrowser() {
  const previous = Object.getOwnPropertyDescriptor(navigator, 'credentials');
  const credential = Object.getOwnPropertyDescriptor(window, 'PublicKeyCredential');
  const secure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
  Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class {} });
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { create: vi.fn(), get: vi.fn() } });
  onTestFinished(() => {
    for (const [target, key, descriptor] of [[navigator, 'credentials', previous],
      [window, 'PublicKeyCredential', credential], [window, 'isSecureContext', secure]]) {
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else Reflect.deleteProperty(target, key);
    }
  });
}
