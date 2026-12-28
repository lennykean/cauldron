/* Lets a program find our descriptions of terminals, too, if the image has none. An empty entry stands for the usual places. */
#include <stdlib.h>

__attribute__((constructor)) static void also_look_in_our_folder(void) {
  setenv("TERMINFO_DIRS", ":/opt/cauldron/share/terminfo", 0);
}
