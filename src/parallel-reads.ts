export async function readInOrder<Item, Result>(
  items: readonly Item[], read: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const pending = items.entries();
  const results: Result[] = new Array(items.length);
  let stopped = false;
  const workers = Array.from({ length: Math.min(4, items.length) }, async () => {
    while (!stopped) {
      const next = pending.next();
      if (next.done) return;
      const [index, item] = next.value;
      try {
        results[index] = await read(item);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  });
  const failure = (await Promise.allSettled(workers)).find((outcome) => outcome.status === 'rejected');
  if (failure) throw failure.reason;
  return results;
}
