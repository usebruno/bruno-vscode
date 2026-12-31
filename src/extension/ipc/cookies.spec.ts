import { beforeEach, describe, expect, it } from 'vitest';
import { registerCookieHandlers } from './cookies';
import { clearHandlers, handleInvoke, setMessageSender } from './handlers';

describe('cookie channels', () => {
  beforeEach(() => {
    clearHandlers();
    registerCookieHandlers();
  });

  it('are refused to a panel that does not ask for them', async () => {
    await expect(handleInvoke('renderer:list-cookies-for-url', ['http://example.com/'])).rejects.toThrow('not available');
  });

  it('announce a change, also when it fails', async () => {
    const channels: string[] = [];
    setMessageSender((channel) => channels.push(channel));

    await expect(handleInvoke('renderer:add-cookie', [null], true)).rejects.toThrow('Invalid cookie');
    expect(channels).toEqual(['main:cookies-changed']);
  });

  it('answer a panel that shows requests', async () => {
    await expect(handleInvoke('renderer:get-cookie-host', ['http://example.com:3000/a'], true)).resolves.toBe('example.com');
  });
});
