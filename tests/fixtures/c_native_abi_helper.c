#include <stdint.h>
#include <stddef.h>

typedef struct { uint32_t a; uint32_t b; } Pair;
typedef struct { Pair p; uint16_t arr[3]; } Nested;
typedef union { uint32_t a; uint64_t b; } U;

Pair helper_pair(uint32_t a, uint32_t b) {
  Pair p = { a, b };
  return p;
}

uint32_t helper_pair_sum(Pair p) {
  return p.a + p.b;
}

uint32_t helper_ptr(uint32_t* p) {
  return *p + 1;
}

int32_t helper_call_cb(int32_t (*cb)(int32_t), int32_t x) {
  return cb(x);
}

int32_t double_it(int32_t x) {
  return x * 2;
}

size_t helper_size_pair(void) { return sizeof(Pair); }
size_t helper_off_pair_b(void) { return offsetof(Pair, b); }
size_t helper_size_nested(void) { return sizeof(Nested); }
size_t helper_off_nested_arr(void) { return offsetof(Nested, arr); }
size_t helper_size_u(void) { return sizeof(U); }

typedef struct IBase IBase;
typedef struct IChild IChild;

typedef struct IBaseVtbl {
  int32_t (*Get)(IBase* self);
} IBaseVtbl;

struct IBase { IBaseVtbl* lpVtbl; };

typedef struct IChildVtbl {
  IBaseVtbl base;
  int32_t (*Double)(IChild* self, int32_t x);
} IChildVtbl;

struct IChild { IChildVtbl* lpVtbl; };

static int32_t base_get(IBase* self) { (void)self; return 7; }
static int32_t child_double(IChild* self, int32_t x) { (void)self; return x * 2; }

static IChildVtbl child_vtbl = { { base_get }, child_double };
static IChild child_obj = { &child_vtbl };

IChild* helper_make_child(void) { return &child_obj; }
