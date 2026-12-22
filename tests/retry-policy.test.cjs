const test = require("node:test");
const assert = require("node:assert/strict");

const {
    getJitteredRetryDelayMs,
    createRetrySemaphore
} = require("../retry-policy.js");

test("retry one and retry two use their configured inclusive jitter ranges", () => {
    assert.equal(getJitteredRetryDelayMs(1, () => 0), 150);
    assert.equal(getJitteredRetryDelayMs(1, () => 0.5), 300);
    assert.equal(getJitteredRetryDelayMs(1, () => 0.999999), 450);
    assert.equal(getJitteredRetryDelayMs(2, () => 0), 450);
    assert.equal(getJitteredRetryDelayMs(2, () => 0.5), 700);
    assert.equal(getJitteredRetryDelayMs(2, () => 0.999999), 950);
    assert.throws(() => getJitteredRetryDelayMs(0), RangeError);
    assert.throws(() => getJitteredRetryDelayMs(3), RangeError);
});

test("retry semaphore caps concurrent retries and hands released slots to FIFO waiters", async () => {
    const semaphore = createRetrySemaphore(2);
    const [releaseA, releaseB] = await Promise.all([
        semaphore.acquire(),
        semaphore.acquire()
    ]);

    assert.equal(semaphore.activeCount, 2);
    assert.equal(semaphore.queuedCount, 0);

    let thirdAcquired = false;
    let fourthAcquired = false;
    const thirdPromise = semaphore.acquire().then(release => {
        thirdAcquired = true;
        return release;
    });
    const fourthPromise = semaphore.acquire().then(release => {
        fourthAcquired = true;
        return release;
    });

    await Promise.resolve();
    assert.equal(semaphore.activeCount, 2);
    assert.equal(semaphore.queuedCount, 2);
    assert.equal(thirdAcquired, false);
    assert.equal(fourthAcquired, false);

    releaseA();
    const releaseC = await thirdPromise;
    assert.equal(thirdAcquired, true);
    assert.equal(fourthAcquired, false);
    assert.equal(semaphore.activeCount, 2);
    assert.equal(semaphore.queuedCount, 1);

    releaseA();
    releaseC();
    const releaseD = await fourthPromise;
    assert.equal(fourthAcquired, true);
    assert.equal(semaphore.activeCount, 2);
    assert.equal(semaphore.queuedCount, 0);

    releaseB();
    releaseD();
    assert.equal(semaphore.activeCount, 0);
    assert.equal(semaphore.queuedCount, 0);
});

test("retry semaphore rejects invalid concurrency limits", () => {
    assert.throws(() => createRetrySemaphore(0), TypeError);
    assert.throws(() => createRetrySemaphore(1.5), TypeError);
});
