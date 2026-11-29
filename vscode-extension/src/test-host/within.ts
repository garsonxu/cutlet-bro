// 给可能永不返回的宿主操作加期限：超时按失败记录，套件照常返回，VS Code才有机会正常退出。
export async function within<T>(ms: number, work: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}超过${ms / 1000}秒未返回`)), ms);
  });
  try { return await Promise.race([work, late]); } finally { if (timer) clearTimeout(timer); }
}
