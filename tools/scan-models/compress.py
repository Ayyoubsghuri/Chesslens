# Weight-only int8: big Conv/MatMul/Gemm weights stored as int8 + per-channel scale,
# turned back into float32 by Cast*Mul (folded once when the session loads).
import sys, numpy as np, onnx
from onnx import numpy_helper, helper, TensorProto
src, dst = sys.argv[1], sys.argv[2]
m = onnx.load(src)
g = m.graph
init = {i.name: i for i in g.initializer}
users = {}
for n in g.node:
    for k, x in enumerate(n.input):
        users.setdefault(x, []).append((n, k))
new_nodes = []
done = 0
for name, t in list(init.items()):
    us = users.get(name, [])
    if not us or any(n.op_type not in ('Conv', 'MatMul', 'Gemm') or k != 1 for n, k in us):
        continue
    w = numpy_helper.to_array(t).astype(np.float32)
    if w.size < 4096:
        continue
    n0 = us[0][0]
    # channel axis: Conv weight [O,I,kh,kw] -> 0; MatMul B [K,N] -> last; Gemm depends on transB
    if n0.op_type == 'Conv':
        ax = 0
    elif n0.op_type == 'Gemm':
        tb = next((a.i for a in n0.attribute if a.name == 'transB'), 0)
        ax = 0 if tb else w.ndim - 1
    else:
        ax = w.ndim - 1
    red = tuple(i for i in range(w.ndim) if i != ax)
    s = np.abs(w).max(axis=red, keepdims=True) / 127.0
    s[s == 0] = 1.0
    q = np.clip(np.round(w / s), -127, 127).astype(np.int8)
    g.initializer.remove(t)
    g.initializer.extend([numpy_helper.from_array(q, name + '_q8'), numpy_helper.from_array(s.astype(np.float32), name + '_s')])
    new_nodes += [helper.make_node('Cast', [name + '_q8'], [name + '_c'], to=TensorProto.FLOAT),
                  helper.make_node('Mul', [name + '_c', name + '_s'], [name])]
    done += 1
for n in reversed(new_nodes):
    g.node.insert(0, n)
onnx.checker.check_model(m)
onnx.save(m, dst)
print(src, 'quantized', done)
