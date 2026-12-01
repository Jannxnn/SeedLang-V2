# 严格对照：PyTorch 复现 mnist_cnn.seed 的**同一初始化 + 同一批次顺序**，
# 用于判断剩余 0.1~0.2 点差异是"实现 bug"还是"初始化/顺序不同带来的正常波动"。
#
# - 初始化：用同样的 Park–Miller 序列与同样的 scale，按同样的消费顺序赋值；
# - 批次顺序：用同样的 Fisher–Yates（同一随机流）生成每 epoch 的排列；
# - 超参、样本数、步数、网络通道数完全一致。
#
# 用法: py bench/nn/compare_mnist_exact.py [n_train] [epochs] [cosine] [k1] [k2]
#   30000 6 0 16 32  → 复现文档 §16.7（首轮配置）
#   60000 8 1 16 32  → 复现文档 §16.8
#   60000 8 1 32 64  → 复现文档 §16.9（扩容配置，默认）
import sys
import numpy as np
import torch
import torch.nn as nn
import math

D = "bench/nn/data/mnist/"
N_TEST = 10000
N_TRAIN = int(sys.argv[1]) if len(sys.argv) > 1 else 60000
EPOCHS = int(sys.argv[2]) if len(sys.argv) > 2 else 8
COSINE = (sys.argv[3] != "0") if len(sys.argv) > 3 else True
K1 = int(sys.argv[4]) if len(sys.argv) > 4 else 32
K2 = int(sys.argv[5]) if len(sys.argv) > 5 else 64
BATCH, LR, LS = 32, 0.002, 0.05
STEPS = N_TRAIN // BATCH
CRS1, CRS2, FC_IN = 9, 9 * K1, K2 * 49
DEV = "cuda" if torch.cuda.is_available() else "cpu"


class Rng:
    """与 mnist_cnn.seed 的 rngState/rnd() 逐位一致。"""

    def __init__(self):
        self.s = 20261127

    def rnd(self):
        self.s = (self.s * 16807) % 2147483647
        return self.s / 2147483647.0


rng = Rng()


def init_w(n, scale):
    return np.array([scale * (rng.rnd() * 2.0 - 1.0) for _ in range(n)], dtype=np.float32)


def shuffle_in_place(idx):
    """与 mnist_cnn.seed 的 shuffle_in_place 逐位一致：申请一次、每 epoch 原地洗牌。"""
    i = len(idx) - 1
    while i > 0:
        j = int(rng.rnd() * (i + 1))
        idx[i], idx[j] = idx[j], idx[i]
        i -= 1


def load(name, cols):
    return np.fromfile(D + name, dtype=np.float32).reshape(-1, cols)


Xtr = torch.from_numpy(load("train_x.f32", 784)).view(-1, 1, 28, 28)[:N_TRAIN]
Ytr = torch.from_numpy(load("train_y.f32", 1).ravel()).long()[:N_TRAIN]
Xte = torch.from_numpy(load("test_x.f32", 784)).view(-1, 1, 28, 28)[:N_TEST]
Yte = torch.from_numpy(load("test_y.f32", 1).ravel()).long()[:N_TEST]

sc1 = np.sqrt(6.0 / (CRS1 + K1))
sc2 = np.sqrt(6.0 / (CRS2 + K2))
sf1 = np.sqrt(6.0 / (FC_IN + 128))
sf2 = np.sqrt(6.0 / (128 + 10))

net = nn.Sequential(
    nn.Conv2d(1, K1, 3, padding=1), nn.ReLU(), nn.MaxPool2d(2),
    nn.Conv2d(K1, K2, 3, padding=1), nn.ReLU(), nn.MaxPool2d(2),
    nn.Flatten(), nn.Linear(FC_IN, 128), nn.ReLU(), nn.Linear(128, 10),
)

# 按 SeedLang 的消费顺序写权重：Wc1、Wc2、Wf1、Wf2。
# SeedLang 的 conv 权重布局是 (C*R*S, K)，PyTorch 是 (K, C, R, S) —— 转置后一致。
with torch.no_grad():
    net[0].weight.copy_(torch.from_numpy(init_w(CRS1 * K1, sc1).reshape(CRS1, K1).T).reshape(K1, 1, 3, 3))
    net[0].bias.zero_()
    net[3].weight.copy_(torch.from_numpy(init_w(CRS2 * K2, sc2).reshape(CRS2, K2).T).reshape(K2, K1, 3, 3))
    net[3].bias.zero_()
    net[7].weight.copy_(torch.from_numpy(init_w(FC_IN * 128, sf1).reshape(FC_IN, 128).T))
    net[7].bias.zero_()
    net[9].weight.copy_(torch.from_numpy(init_w(128 * 10, sf2).reshape(128, 10).T))
    net[9].bias.zero_()
net.to(DEV)

opt = torch.optim.AdamW(net.parameters(), lr=LR, weight_decay=0.0)
lossf = nn.CrossEntropyLoss(label_smoothing=LS)
print(f"exact-replication  {DEV}  n_train={N_TRAIN} epochs={EPOCHS} batch={BATCH} lr={LR} ls={LS} cosine={COSINE} k1={K1} k2={K2}")


def acc(X, Y):
    net.eval()
    ok = 0
    with torch.no_grad():
        for i in range(0, len(X), 500):
            x, y = X[i:i + 500].to(DEV), Y[i:i + 500].to(DEV)
            ok += (net(x).argmax(1) == y).sum().item()
    return ok / len(X)


perm = list(range(N_TRAIN))
for ep in range(EPOCHS):
    net.train()
    shuffle_in_place(perm)
    tot = 0.0
    for st in range(STEPS):
        rows = perm[st * BATCH:(st + 1) * BATCH]
        x, y = Xtr[rows].to(DEV), Ytr[rows].to(DEV)
        # 与 SeedLang 相同的余弦退火（COSINE=False 时保持恒定学习率）
        if COSINE:
            lr = LR * 0.5 * (1.0 + math.cos(math.pi * (ep * STEPS + st) / (EPOCHS * STEPS)))
        else:
            lr = LR
        for g in opt.param_groups:
            g["lr"] = lr
        opt.zero_grad()
        loss = lossf(net(x), y)
        loss.backward()
        opt.step()
        tot += loss.item() * BATCH
    print(f"epoch {ep + 1}  loss {tot / (STEPS * BATCH):.6f}  train {acc(Xtr, Ytr) * 100:.2f}%  test {acc(Xte, Yte) * 100:.2f}%")


# 分类别准确率：与 SeedLang 输出对照，判断误差是否是均匀散点
net.eval()
pred = []
with torch.no_grad():
    for i in range(0, len(Xte), 500):
        pred.append(net(Xte[i:i + 500].to(DEV)).argmax(1).cpu())
pred = torch.cat(pred)
for k in range(10):
    m = Yte == k
    print(f"  class {k}  {(pred[m] == k).float().mean().item() * 100:.2f}%  ({int((pred[m] == k).sum())}/{int(m.sum())})")
