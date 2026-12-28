export function deferred<Value = void>() {
  let resolve: (value: Value | PromiseLike<Value>) => void = () => undefined;
  let reject: (reason: Error) => void = () => undefined;
  const promise = new Promise<Value>((res, rej) => { resolve = res; reject = rej; });

  return { promise, resolve, reject };
}
