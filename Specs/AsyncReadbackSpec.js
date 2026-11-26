import { AsyncReadbackQueue } from "../src/gpu/AsyncReadback.js";

function createMockWebGl2Readback({
  waitTicks = 2,
  payload = [10, 20, 30, 255],
} = {}) {
  let finishCalled = false;
  let flushCount = 0;
  let createdBuffers = 0;
  let deletedBuffers = 0;
  let deletedSyncs = 0;
  let activePolls = 0;

  const gl = {
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    FLOAT: 0x1406,
    PIXEL_PACK_BUFFER: 0x88eb,
    STREAM_READ: 0x88e1,
    READ_FRAMEBUFFER: 0x8ca8,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
    ALREADY_SIGNALED: 0x911a,
    TIMEOUT_EXPIRED: 0x911b,
    CONDITION_SATISFIED: 0x911c,
    WAIT_FAILED: 0x911d,
    finish() {
      finishCalled = true;
    },
    flush() {
      flushCount++;
    },
    getParameter() {
      return null;
    },
    bindFramebuffer() {},
    createBuffer() {
      createdBuffers++;
      return { id: createdBuffers };
    },
    deleteBuffer() {
      deletedBuffers++;
    },
    bindBuffer() {},
    bufferData() {},
    readPixels() {},
    fenceSync() {
      return { remaining: waitTicks };
    },
    clientWaitSync(sync) {
      activePolls++;
      if (sync.remaining > 0) {
        sync.remaining--;
        return gl.TIMEOUT_EXPIRED;
      }
      return gl.CONDITION_SATISFIED;
    },
    getBufferSubData(_target, _offset, out) {
      for (let i = 0; i < Math.min(out.length, payload.length); i++) {
        out[i] = payload[i];
      }
    },
    deleteSync() {
      deletedSyncs++;
    },
  };

  return {
    gl,
    stats: () => ({
      finishCalled,
      flushCount,
      createdBuffers,
      deletedBuffers,
      deletedSyncs,
      activePolls,
    }),
  };
}

function createMockWebGpuDevice(sourceBytes) {
  let createdBuffers = 0;
  let destroyedBuffers = 0;
  const device = {
    createBuffer({ size }) {
      createdBuffers++;
      const backing = new Uint8Array(size);
      return {
        size,
        backing,
        async mapAsync() {},
        getMappedRange(offset, length) {
          return backing.buffer.slice(offset, offset + length);
        },
        unmap() {},
        destroy() {
          destroyedBuffers++;
        },
      };
    },
    createCommandEncoder() {
      return {
        copyBufferToBuffer(src, srcOffset, dst, dstOffset, size) {
          dst.backing.set(src.subarray(srcOffset, srcOffset + size), dstOffset);
        },
        finish() {
          return {};
        },
      };
    },
    queue: {
      submit() {},
    },
  };
  return {
    device,
    sourceBuffer: new Uint8Array(sourceBytes),
    stats: () => ({ createdBuffers, destroyedBuffers }),
  };
}

describe("AsyncReadbackQueue", function () {
  it("reads WebGL2 framebuffers asynchronously without gl.finish and triggers requestRender", async function () {
    let renderRequests = 0;
    const queue = new AsyncReadbackQueue({
      pollIntervalMs: 1,
      requestRender: () => {
        renderRequests++;
      },
    });
    const mock = createMockWebGl2Readback({
      waitTicks: 2,
      payload: [42, 84, 126, 195],
    });

    const first = await queue.readWebGl2Framebuffer(mock.gl, {
      width: 1,
      height: 1,
    });
    expect(first[0]).toBe(42);
    expect(first[1]).toBe(84);
    expect(first[2]).toBe(126);
    expect(first[3]).toBe(195);
    expect(mock.stats().finishCalled).toBe(false);
    expect(mock.stats().flushCount).toBe(1);
    expect(mock.stats().deletedSyncs).toBe(1);
    expect(renderRequests).toBe(1);

    // Deuxième lecture de même taille : le PBO est recyclé du pool
    await queue.readWebGl2Framebuffer(mock.gl, { width: 1, height: 1 });
    expect(mock.stats().createdBuffers).toBe(1);
    expect(renderRequests).toBe(2);

    // Destruction : le PBO en pool est libéré proprement
    queue.destroy();
    expect(mock.stats().deletedBuffers).toBe(1);
  });

  it("reads WebGPU buffers via recycled staging buffers and releases them on destroy", async function () {
    let renderRequests = 0;
    const queue = new AsyncReadbackQueue({
      requestRender: () => {
        renderRequests++;
      },
    });
    const mock = createMockWebGpuDevice([1, 2, 3, 4, 5, 6, 7, 8]);

    const out1 = await queue.readWebGpuBuffer(
      mock.device,
      mock.sourceBuffer,
      8,
    );
    expect(out1.length).toBe(8);
    expect(out1[0]).toBe(1);
    expect(out1[7]).toBe(8);
    expect(renderRequests).toBe(1);

    const out2 = await queue.readWebGpuBuffer(
      mock.device,
      mock.sourceBuffer,
      8,
    );
    expect(out2[3]).toBe(4);
    expect(mock.stats().createdBuffers).toBe(1);

    queue.destroy();
    expect(mock.stats().destroyedBuffers).toBe(1);
  });
});
