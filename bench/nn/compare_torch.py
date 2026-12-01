"""与 NumPy / PyTorch(CPU/CUDA) 的对照基准。

只测两件事，避免拿不同任务对比：
  1. 矩阵乘吞吐（384³、1024³）
  2. 同结构 MLP（63-24-10, batch 16）训练 400 步的耗时

运行：py -3 bench/nn/compare_torch.py
"""

import time

import numpy as np
import torch


def bench(fn, reps=3):
    fn()  # warmup
    best = float("inf")
    for _ in range(reps):
        t0 = time.perf_counter()
        fn()
        best = min(best, time.perf_counter() - t0)
    return best


def gflops(n, seconds):
    return 2.0 * n * n * n / seconds / 1e9


def matmul_table():
    print("== matmul ==")
    print(f"{'size':>6} {'impl':<22} {'ms':>10} {'GFLOP/s':>10}")
    for n in (384, 1024):
        a64 = np.random.randn(n, n)
        b64 = np.random.randn(n, n)
        a32 = a64.astype(np.float32)
        b32 = b64.astype(np.float32)

        s = bench(lambda: a64 @ b64)
        print(f"{n:>6} {'numpy float64':<22} {s*1e3:>10.2f} {gflops(n, s):>10.2f}")

        s = bench(lambda: a32 @ b32)
        print(f"{n:>6} {'numpy float32':<22} {s*1e3:>10.2f} {gflops(n, s):>10.2f}")

        ta64 = torch.from_numpy(a64)
        tb64 = torch.from_numpy(b64)
        s = bench(lambda: ta64 @ tb64)
        print(f"{n:>6} {'torch cpu float64':<22} {s*1e3:>10.2f} {gflops(n, s):>10.2f}")

        ta32 = torch.from_numpy(a32)
        tb32 = torch.from_numpy(b32)
        s = bench(lambda: ta32 @ tb32)
        print(f"{n:>6} {'torch cpu float32':<22} {s*1e3:>10.2f} {gflops(n, s):>10.2f}")

        if torch.cuda.is_available():
            ga = ta32.cuda()
            gb = tb32.cuda()
            torch.cuda.synchronize()

            def run():
                ga @ gb
                torch.cuda.synchronize()

            s = bench(run, reps=5)
            print(f"{n:>6} {'torch cuda fp32':<22} {s*1e3:>10.2f} {gflops(n, s):>10.2f}")
    print()


class MLP(torch.nn.Module):
    def __init__(self):
        super().__init__()
        self.fc1 = torch.nn.Linear(63, 24)
        self.fc2 = torch.nn.Linear(24, 10)
        self.drop = torch.nn.Dropout(0.1)

    def forward(self, x):
        h = torch.relu(self.fc1(x))
        return self.fc2(self.drop(h))


def train_steps(device, steps=400, batch=16, lr=5e-3):
    torch.manual_seed(0)
    model = MLP().to(device)
    opt = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=0.01)
    lossf = torch.nn.CrossEntropyLoss(label_smoothing=0.05)
    x = torch.randn(BATCH_TOTAL, 63, device=device)
    y = torch.randint(0, 10, (BATCH_TOTAL,), device=device)

    # warmup
    for _ in range(5):
        idx = torch.randint(0, BATCH_TOTAL, (batch,), device=device)
        opt.zero_grad(set_to_none=True)
        loss = lossf(model(x[idx]), y[idx])
        loss.backward()
        opt.step()
    if device.type == "cuda":
        torch.cuda.synchronize()

    t0 = time.perf_counter()
    for _ in range(steps):
        idx = torch.randint(0, BATCH_TOTAL, (batch,), device=device)
        opt.zero_grad(set_to_none=True)
        loss = lossf(model(x[idx]), y[idx])
        loss.backward()
        opt.step()
    if device.type == "cuda":
        torch.cuda.synchronize()
    return (time.perf_counter() - t0) * 1e3


BATCH_TOTAL = 320


def train_table():
    print("== MLP 63-24-10, batch 16, 400 步 (AdamW + dropout + label smoothing) ==")
    print(f"torch threads: {torch.get_num_threads()}")
    cpu_ms = train_steps(torch.device("cpu"))
    print(f"{'torch cpu':<16} {cpu_ms:>10.2f} ms   {cpu_ms/400*1000:>8.1f} us/step")
    if torch.cuda.is_available():
        gpu_ms = train_steps(torch.device("cuda"))
        print(f"{'torch cuda':<16} {gpu_ms:>10.2f} ms   {gpu_ms/400*1000:>8.1f} us/step")


if __name__ == "__main__":
    matmul_table()
    train_table()
