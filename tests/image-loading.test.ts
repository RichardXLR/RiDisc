import { afterEach, describe, expect, it, vi } from 'vitest';
import { compressAvatarFile, compressImageFile } from '@ridisc/core';

function image(width = 320) {
  const revoke = vi.spyOn(URL, 'revokeObjectURL');
  vi.stubGlobal('Image', class {
    naturalWidth = width;
    naturalHeight = 120;
    onload!: () => void;
    set src(_value: string) { queueMicrotask(() => this.onload()); }
  });
  const canvas = {
    getContext: () => ({ drawImage: vi.fn(), clearRect: vi.fn() }),
    toDataURL: vi.fn(() => 'data:,'),
  };
  vi.stubGlobal('document', { createElement: () => canvas });
  return { canvas, revoke };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each([compressAvatarFile, compressImageFile])('%s', (compress) => {
  it('rejects encoding exceptions and releases its temporary URL', async () => {
    const { canvas, revoke } = image();
    canvas.toDataURL.mockImplementationOnce(() => { throw new Error('encoder failed'); });
    await expect(compress(new Blob(['image']))).rejects.toThrow('encoder failed');
    expect(revoke).toHaveBeenCalledTimes(1);
  });
  it('never returns an empty canvas as a valid image', async () => {
    image();
    await expect(compress(new Blob(['image']))).rejects.toThrow(/compressão/);
  });
  it('rejects zero width before encoding', async () => {
    const { canvas } = image(0);
    await expect(compress(new Blob(['image']))).rejects.toThrow(/dimensões/);
    expect(canvas.toDataURL).not.toHaveBeenCalled();
  });
});
