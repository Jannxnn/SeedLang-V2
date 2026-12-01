# 工业级基线：PyTorch CNN 在 MNIST 上的实测上限（回答"能不能 100%"）
# 用法: py bench/nn/compare_mnist_torch.py <idx.gz 目录>
import gzip
import sys

import numpy as np
import torch
import torch.nn as nn

SRC = sys.argv[1] if len(sys.argv) > 1 else r"C:\Users\www61\AppData\Local\Temp\slblas\mnist"
DEV = "cuda" if torch.cuda.is_available() else "cpu"


def read_images(p):
    b = gzip.open(p, "rb").read()
    n = int.from_bytes(b[4:8], "big")
    return np.frombuffer(b[16:], dtype=np.uint8).reshape(n, 1, 28, 28).astype(np.float32) / 255.0


def read_labels(p):
    b = gzip.open(p, "rb").read()
    return np.frombuffer(b[8:], dtype=np.uint8).astype(np.int64)


Xtr = torch.from_numpy(read_images(SRC + r"\train-images-idx3-ubyte.gz"))
Ytr = torch.from_numpy(read_labels(SRC + r"\train-labels-idx1-ubyte.gz"))
Xte = torch.from_numpy(read_images(SRC + r"\t10k-images-idx3-ubyte.gz"))
Yte = torch.from_numpy(read_labels(SRC + r"\t10k-labels-idx1-ubyte.gz"))
print(f"train {len(Xtr)}  test {len(Xte)}  device {DEV}")

net = nn.Sequential(
    nn.Conv2d(1, 32, 3, padding=1), nn.ReLU(),
    nn.Conv2d(32, 64, 3, padding=1), nn.ReLU(), nn.MaxPool2d(2),
    nn.Conv2d(64, 128, 3, padding=1), nn.ReLU(), nn.MaxPool2d(2),
    nn.Flatten(), nn.Linear(128 * 7 * 7, 128), nn.ReLU(), nn.Dropout(0.3),
    nn.Linear(128, 10),
).to(DEV)
opt = torch.optim.Adam(net.parameters(), lr=1e-3)
lossf = nn.CrossEntropyLoss()

EPOCHS, BATCH = 8, 128
n = len(Xtr)
for ep in range(EPOCHS):
    net.train()
    perm = torch.randperm(n)
    tot = 0.0
    for i in range(0, n, BATCH):
        idx = perm[i:i + BATCH]
        x, y = Xtr[idx].to(DEV), Ytr[idx].to(DEV)
        opt.zero_grad()
        out = net(x)
        loss = lossf(out, y)
        loss.backward()
        opt.step()
        tot += loss.item() * len(idx)
    net.eval()
    with torch.no_grad():
        # 训练集抽 1 万条估训练准确率，测试集全量
        tr_pred = net(Xtr[:10000].to(DEV)).argmax(1).cpu()
        tr_acc = (tr_pred == Ytr[:10000]).float().mean().item()
        te_logits = net(Xte.to(DEV))
        te_pred = te_logits.argmax(1).cpu()
        te_acc = (te_pred == Yte).float().mean().item()
        conf = torch.softmax(te_logits, 1).max(1).values.cpu()
    print(f"epoch {ep+1}  loss {tot/n:.4f}  train {tr_acc*100:.2f}%  test {te_acc*100:.2f}%")

# 高置信度判错 = 大概率是测试集标注错误
wrong = te_pred != Yte
high_conf_wrong = (wrong & (conf > 0.99)).sum().item()
print(f"\n总错判 {wrong.sum().item()} / {len(Yte)}  其中置信度>0.99 的 {high_conf_wrong} 条（多数为标注错误）")
print(f"结论：测试集准确率 {te_acc*100:.2f}%，未达 100%")
