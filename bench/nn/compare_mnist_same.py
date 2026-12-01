# 同结构对照：PyTorch 跑与 mnist_cnn.seed 完全相同的网络/超参/数据量
# 目的：区分"实现有 bug"与"这套配置本来就只有 98.x%"
# 用法: py bench/nn/compare_mnist_same.py
import numpy as np
import torch
import torch.nn as nn

D = "bench/nn/data/mnist/"
N_TRAIN, N_TEST = 30000, 2000
EPOCHS, BATCH, LR = 6, 32, 0.002
DEV = "cuda" if torch.cuda.is_available() else "cpu"


def load(name, cols):
    return np.fromfile(D + name, dtype=np.float32).reshape(-1, cols)


Xtr = torch.from_numpy(load("train_x.f32", 784)).view(-1, 1, 28, 28)[:N_TRAIN]
Ytr = torch.from_numpy(load("train_y.f32", 1).ravel()).long()[:N_TRAIN]
Xte = torch.from_numpy(load("test_x.f32", 784)).view(-1, 1, 28, 28)[:N_TEST]
Yte = torch.from_numpy(load("test_y.f32", 1).ravel()).long()[:N_TEST]

net = nn.Sequential(
    nn.Conv2d(1, 16, 3, padding=1), nn.ReLU(), nn.MaxPool2d(2),
    nn.Conv2d(16, 32, 3, padding=1), nn.ReLU(), nn.MaxPool2d(2),
    nn.Flatten(), nn.Linear(1568, 128), nn.ReLU(), nn.Linear(128, 10),
).to(DEV)
opt = torch.optim.AdamW(net.parameters(), lr=LR, weight_decay=0.0)
lossf = nn.CrossEntropyLoss(label_smoothing=0.05)
print(f"same-structure baseline  {DEV}  n_train={N_TRAIN} epochs={EPOCHS} batch={BATCH} lr={LR} ls=0.05")


def acc(X, Y):
    net.eval()
    ok = 0
    with torch.no_grad():
        for i in range(0, len(X), 500):
            x, y = X[i:i + 500].to(DEV), Y[i:i + 500].to(DEV)
            ok += (net(x).argmax(1) == y).sum().item()
    return ok / len(X)


for ep in range(EPOCHS):
    net.train()
    perm = torch.randperm(len(Xtr))
    tot = 0.0
    for i in range(0, len(Xtr), BATCH):
        idx = perm[i:i + BATCH]
        x, y = Xtr[idx].to(DEV), Ytr[idx].to(DEV)
        opt.zero_grad()
        loss = lossf(net(x), y)
        loss.backward()
        opt.step()
        tot += loss.item() * len(idx)
    print(f"epoch {ep+1}  loss {tot/len(Xtr):.6f}  train {acc(Xtr, Ytr)*100:.2f}%  test {acc(Xte, Yte)*100:.2f}%")
