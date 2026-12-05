export async function runWithConcurrency<T>(
    items: readonly T[],
    limit: number,
    worker: (item: T, index: number) => Promise<void>,
) {
    if (!items.length) return;

    let next = 0;
    let failed = false;
    let firstError: unknown;
    const count = Math.min(Math.max(1, limit), items.length);

    const run = async () => {
        while (!failed) {
            const index = next++;
            if (index >= items.length) return;

            try {
                await worker(items[index], index);
            }
            catch (error) {
                if (!failed) {
                    failed = true;
                    firstError = error;
                }
                return;
            }
        }
    };

    await Promise.all(Array.from({ length: count }, run));
    if (failed) throw firstError;
}
