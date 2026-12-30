#include <stdbool.h>
#include <stdint.h>

int64_t shipping(int64_t subtotal, bool member) {
  return (member || subtotal >= 5000) ? 0 : 795;
}
