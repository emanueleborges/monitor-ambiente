// Usado por test_edge_firmware.py: lê "t h p" por linha e imprime "erro anomalia" quando pronto.
#include <stdio.h>
#include "edge_detector.h"
int main() {
  static EdgeDetector d;
  float t, h, p;
  while (scanf("%f %f %f", &t, &h, &p) == 3) {
    EdgeResult r = d.push(t, h, p);
    if (r.ready) printf("%.7g %d %d\n", r.error, r.anomaly ? 1 : 0, r.worst);
    else printf("-\n");
  }
  return 0;
}
