/**
 * 取音频落地层的单测（0.93.6）。
 *
 * 这里**不打真网络**：`resolveAudioSource` 的网络安全靠注入的 `checkUrl` 钉住，
 * 并发分块的正确性由 `downloadAudio` 的路径与常量约束表达。真机验证另行做过
 * （3 并发 × 4 MB 分块，156.8 MB 实下，见 `docs/design-notes.md`）。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AUDIO_MAX_BYTES, AudioFetchError, formatBytes, resolveAudioSource } from '../src/host/audio-fetch.js';
import { parseProxyUrl } from '../src/host/proxy-fetch.js';

describe('parseProxyUrl', () => {
  it('认 http://host:port，并把末尾斜杠去掉', () => {
    assert.deepEqual(parseProxyUrl('http://127.0.0.1:10806'), { host: '127.0.0.1', port: 10806, auth: '' });
    assert.deepEqual(parseProxyUrl('  http://127.0.0.1:10806/  '), { host: '127.0.0.1', port: 10806, auth: '' });
  });

  it('认带账号密码的代理', () => {
    assert.deepEqual(
      parseProxyUrl('http://user:p%40ss@10.0.0.2:3128'),
      { host: '10.0.0.2', port: 3128, auth: 'user:p@ss' },
    );
  });

  it('没写端口按 80', () => {
    assert.deepEqual(parseProxyUrl('http://127.0.0.1'), { host: '127.0.0.1', port: 80, auth: '' });
  });

  it('★ socks5 / https 一律 null：两条取音频路径都只支持 HTTP CONNECT', () => {
    // 认了却跑不通比直接拒掉更费时间 —— 用户会以为「填了代理还是不行」是插件的 bug。
    assert.equal(parseProxyUrl('socks5://127.0.0.1:1080'), null);
    assert.equal(parseProxyUrl('https://127.0.0.1:8443'), null);
  });

  it('空值与非 URL 一律 null', () => {
    for (const bad of ['', '   ', '127.0.0.1:10806', 'http://', 'not a url']) {
      assert.equal(parseProxyUrl(bad), null, String(bad));
    }
  });
});

describe('formatBytes', () => {
  it('按量级换单位', () => {
    assert.equal(formatBytes(0), '0 MB');
    assert.equal(formatBytes(512 * 1024), '512 KB');
    assert.equal(formatBytes(164441264), '156.8 MB');
  });

  it('异常输入不抛错', () => {
    for (const bad of [undefined, null, Number.NaN, -1, 'abc']) {
      assert.equal(formatBytes(bad), '0 MB', String(bad));
    }
  });
});

describe('resolveAudioSource', () => {
  it('★ 守卫拒绝时抛 AUDIO_BLOCKED，且消息里带上是哪条地址', async () => {
    const url = 'http://127.0.0.1:8080/secret.mp3';
    await assert.rejects(
      () => resolveAudioSource(url, {
        checkUrl: async () => ({ ok: false, reason: '私网地址' }),
      }),
      (error) => {
        assert.ok(error instanceof AudioFetchError);
        assert.equal(error.code, 'AUDIO_BLOCKED');
        assert.match(error.message, /私网地址/);
        assert.match(error.message, /127\.0\.0\.1/);
        return true;
      },
    );
  });

  it('空地址给 AUDIO_NO_URL，不去解析 undefined', async () => {
    await assert.rejects(
      () => resolveAudioSource('   ', { checkUrl: async () => ({ ok: true }) }),
      (error) => error instanceof AudioFetchError && error.code === 'AUDIO_NO_URL',
    );
  });

  it('1 GB 上限是常量，不是散在代码里的魔法数', () => {
    assert.equal(AUDIO_MAX_BYTES, 1024 * 1024 * 1024);
  });
});
