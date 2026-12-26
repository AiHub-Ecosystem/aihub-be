import {
  type PagedLegacyItems,
  fetchRandomPagedItem,
  pickAtMostOne,
} from './random-selection';

function sequenceRandom(values: readonly number[]): () => number {
  let index = 0;
  return () => {
    const value = values[index] ?? 0;
    index += 1;
    return value;
  };
}

function pageFetcher<T>(pages: ReadonlyMap<number, PagedLegacyItems<T>>): {
  readonly fetchPage: (page: number) => Promise<PagedLegacyItems<T>>;
  readonly requested: number[];
} {
  const requested: number[] = [];
  return {
    requested,
    async fetchPage(page) {
      requested.push(page);
      const result = pages.get(page);
      if (result === undefined) {
        throw new Error(`Unexpected page ${page}`);
      }
      return result;
    },
  };
}

describe('pickAtMostOne', () => {
  it('returns an empty list without calling random for an empty bank', () => {
    const random = jest.fn(() => 0.5);
    expect(pickAtMostOne([], random)).toEqual([]);
    expect(random).not.toHaveBeenCalled();
  });

  it('returns the sole item from a one-item list', () => {
    expect(pickAtMostOne(['a'], () => 0)).toEqual(['a']);
    expect(pickAtMostOne(['a'], () => 0.999)).toEqual(['a']);
  });

  it.each([
    [0, ['a']],
    [0.5, ['b']],
    [0.99, ['c']],
  ])('selects the expected item for sample %s', (sample, expected) => {
    expect(pickAtMostOne(['a', 'b', 'c'], () => sample)).toEqual(expected);
  });
});

describe('fetchRandomPagedItem', () => {
  it.each([0, 3])(
    'returns an empty list when page 1 is empty even if totalPages is %i',
    async (totalPages) => {
      const { fetchPage, requested } = pageFetcher(
        new Map([[1, { totalPages, items: [] }]]),
      );
      const random = jest.fn(() => 0.5);

      await expect(fetchRandomPagedItem(fetchPage, random)).resolves.toEqual(
        [],
      );
      expect(requested).toEqual([1]);
      expect(random).not.toHaveBeenCalled();
    },
  );

  it('picks from page 1 without a second request when totalPages is 0 and page 1 has items', async () => {
    const { fetchPage, requested } = pageFetcher(
      new Map([[1, { totalPages: 0, items: ['a', 'b', 'c'] }]]),
    );

    await expect(fetchRandomPagedItem(fetchPage, () => 0.99)).resolves.toEqual([
      'c',
    ]);
    expect(requested).toEqual([1]);
  });

  it('reuses page 1 without a second request when page 1 is chosen', async () => {
    const { fetchPage, requested } = pageFetcher(
      new Map([[1, { totalPages: 3, items: ['a'] }]]),
    );

    await expect(fetchRandomPagedItem(fetchPage, () => 0)).resolves.toEqual([
      'a',
    ]);
    expect(requested).toEqual([1]);
  });

  it('fetches the chosen later page and picks one item from it', async () => {
    const { fetchPage, requested } = pageFetcher(
      new Map([
        [1, { totalPages: 3, items: ['a'] }],
        [2, { totalPages: 3, items: ['b1', 'b2', 'b3'] }],
      ]),
    );

    await expect(
      fetchRandomPagedItem(fetchPage, sequenceRandom([0.5, 0.99])),
    ).resolves.toEqual(['b3']);
    expect(requested).toEqual([1, 2]);
  });

  it('falls back to one item from page 1 when the chosen later page is empty', async () => {
    const { fetchPage, requested } = pageFetcher(
      new Map([
        [1, { totalPages: 3, items: ['a1', 'a2', 'a3'] }],
        [3, { totalPages: 3, items: [] }],
      ]),
    );

    await expect(
      fetchRandomPagedItem(fetchPage, sequenceRandom([0.99, 0.5])),
    ).resolves.toEqual(['a2']);
    expect(requested).toEqual([1, 3]);
  });
});
