'use strict';

const {
  defaultRequestImpl
} = require('../lib/reolink-client');

describe('defaultRequestImpl error handling and bounds', () => {
  test('retirement before a synthetic socket becomes ready suppresses the entire request body', async () => {
    const { EventEmitter } = require('node:events');
    const req = Object.assign(new EventEmitter(), { write: jest.fn(), end: jest.fn(), destroy: jest.fn() });
    const request = jest.spyOn(require('node:https'), 'request').mockReturnValue(req);
    try {
      const controller = new AbortController();
      const result = defaultRequestImpl({ url: 'https://fixture.invalid/test', signal: controller.signal, body: 'synthetic' });
      const socket = Object.assign(new EventEmitter(), { connecting: true });
      req.emit('socket', socket);
      controller.abort();
      socket.emit('secureConnect');
      await expect(result).rejects.toMatchObject({ code: 'CAMERA_UNAVAILABLE' });
      expect(req.write).not.toHaveBeenCalled();
      expect(req.end).not.toHaveBeenCalled();
      expect(req.destroy).toHaveBeenCalledTimes(1);
    } finally { request.mockRestore(); }
  });

  test('defaultRequestImpl handles redirect response by rejecting', async () => {
    const originalHttpsRequest = require('https').request;
    require('https').request = jest.fn((options, cb) => {
      setTimeout(() => {
        cb({
          statusCode: 301,
          resume: jest.fn(),
          headers: {}
        });
      }, 1);
      return {
        on: jest.fn(),
        write: jest.fn(),
        end: jest.fn(),
        destroy: jest.fn()
      };
    });

    try {
      await expect(defaultRequestImpl({
        url: 'https://192.168.1.10/test',
        pinnedFingerprint: '11:22:33',
        timeoutMs: 1000
      })).rejects.toMatchObject({ code: 'CAMERA_RESPONSE_INVALID' });
    } finally {
      require('https').request = originalHttpsRequest;
    }
  });

  test('defaultRequestImpl handles data exceeding maxBytes', async () => {
    const originalHttpsRequest = require('https').request;
    require('https').request = jest.fn((options, cb) => {
      const { EventEmitter } = require('events');
      const res = new EventEmitter();
      res.statusCode = 200;
      res.destroy = jest.fn();
      setTimeout(() => {
        cb(res);
        res.emit('data', Buffer.alloc(100));
      }, 1);
      return {
        on: jest.fn(),
        write: jest.fn(),
        end: jest.fn(),
        destroy: jest.fn()
      };
    });

    try {
      await expect(defaultRequestImpl({
        url: 'https://192.168.1.10/test',
        pinnedFingerprint: '11:22:33',
        maxBytes: 50,
        timeoutMs: 1000
      })).rejects.toMatchObject({ code: 'CAMERA_RESPONSE_INVALID' });
    } finally {
      require('https').request = originalHttpsRequest;
    }
  });

  test('defaultRequestImpl handles successful response and body concatenation', async () => {
    const originalHttpsRequest = require('https').request;
    require('https').request = jest.fn((options, cb) => {
      const { EventEmitter } = require('events');
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = { 'content-type': 'image/jpeg' };
      setTimeout(() => {
        cb(res);
        res.emit('data', Buffer.from('part1'));
        res.emit('data', Buffer.from('part2'));
        res.emit('end');
      }, 1);
      return {
        on: jest.fn(),
        write: jest.fn(),
        end: jest.fn(),
        destroy: jest.fn()
      };
    });

    try {
      const res = await defaultRequestImpl({
        url: 'https://192.168.1.10/test',
        pinnedFingerprint: '11:22:33',
        body: 'post-body',
        timeoutMs: 1000
      });
      expect(res.statusCode).toBe(200);
      expect(res.body.toString('utf8')).toBe('part1part2');
    } finally {
      require('https').request = originalHttpsRequest;
    }
  });

  test('defaultRequestImpl handles request timeout', async () => {
    const originalHttpsRequest = require('https').request;
    const { EventEmitter } = require('events');
    require('https').request = jest.fn(() => {
      const req = new EventEmitter();
      req.destroy = jest.fn();
      req.write = jest.fn();
      req.end = jest.fn();
      return req;
    });

    try {
      await expect(defaultRequestImpl({
        url: 'https://192.168.1.10/test',
        pinnedFingerprint: '11:22:33',
        timeoutMs: 10
      })).rejects.toMatchObject({ code: 'CAMERA_TIMEOUT' });
    } finally {
      require('https').request = originalHttpsRequest;
    }
  });

  test('defaultRequestImpl handles socket errors and maps to CAMERA_UNREACHABLE', async () => {
    const originalHttpsRequest = require('https').request;
    const { EventEmitter } = require('events');
    require('https').request = jest.fn(() => {
      const req = new EventEmitter();
      req.write = jest.fn();
      req.end = jest.fn();
      setTimeout(() => {
        const err = new Error('ECONNRESET');
        err.code = 'ECONNRESET';
        req.emit('error', err);
      }, 5);
      return req;
    });

    try {
      await expect(defaultRequestImpl({
        url: 'https://192.168.1.10/test',
        pinnedFingerprint: '11:22:33',
        timeoutMs: 1000
      })).rejects.toMatchObject({ code: 'CAMERA_UNREACHABLE' });
    } finally {
      require('https').request = originalHttpsRequest;
    }
  });

  test('defaultRequestImpl handles response stream errors', async () => {
    const originalHttpsRequest = require('https').request;
    require('https').request = jest.fn((options, cb) => {
      const { EventEmitter } = require('events');
      const res = new EventEmitter();
      res.statusCode = 200;
      setTimeout(() => {
        cb(res);
        const err = new Error('stream broke');
        res.emit('error', err);
      }, 1);
      return {
        on: jest.fn(),
        write: jest.fn(),
        end: jest.fn(),
        destroy: jest.fn()
      };
    });

    try {
      await expect(defaultRequestImpl({
        url: 'https://192.168.1.10/test',
        pinnedFingerprint: '11:22:33',
        timeoutMs: 1000
      })).rejects.toMatchObject({ code: 'CAMERA_UNREACHABLE' });
    } finally {
      require('https').request = originalHttpsRequest;
    }
  });

  test('defaultRequestImpl with already set Content-Length and body', async () => {
    const originalHttpsRequest = require('https').request;
    require('https').request = jest.fn((options, cb) => {
      const { EventEmitter } = require('events');
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = { 'content-type': 'text/plain' };
      setTimeout(() => {
        cb(res);
        res.emit('data', Buffer.from('ok'));
        res.emit('end');
      }, 1);
      return {
        on: jest.fn(),
        write: jest.fn(),
        end: jest.fn(),
        destroy: jest.fn()
      };
    });

    try {
      const res = await defaultRequestImpl({
        url: 'https://192.168.1.50/test',
        body: 'hello',
        headers: { 'content-length': 5 },
        pinnedFingerprint: '11:22',
        timeoutMs: 0
      });
      expect(res.statusCode).toBe(200);
    } finally {
      require('https').request = originalHttpsRequest;
    }
  });

  test('defaultRequestImpl with default params and finish called twice', async () => {
    const originalHttpsRequest = require('https').request;
    require('https').request = jest.fn((options, cb) => {
      const { EventEmitter } = require('events');
      const res = new EventEmitter();
      res.statusCode = 200;
      setTimeout(() => {
        cb(res);
        res.emit('end');
        res.emit('error', new Error('late error'));
      }, 1);
      return {
        on: jest.fn(),
        write: jest.fn(),
        end: jest.fn()
      };
    });

    try {
      const res = await defaultRequestImpl({
        url: 'https://192.168.1.50/test'
      });
      expect(res.statusCode).toBe(200);
    } finally {
      require('https').request = originalHttpsRequest;
    }
  });

  test('timeout when req has no destroy function', async () => {
    const originalHttpsRequest = require('https').request;
    require('https').request = jest.fn(() => ({
      on: jest.fn(),
      write: jest.fn(),
      end: jest.fn()
    }));

    try {
      await expect(defaultRequestImpl({
        url: 'https://192.168.1.50/test',
        timeoutMs: 1
      })).rejects.toMatchObject({ code: 'CAMERA_TIMEOUT' });
    } finally {
      require('https').request = originalHttpsRequest;
    }
  });
});
