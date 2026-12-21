---- MODULE Planted ----
\* A planted bug: IF Bug("name") THEN <the bug> ELSE <the design>. A check names the bugs it plants
\* (Bugs = {"name"}); a check of the design plants none (Bugs = {}).
CONSTANT Bugs
Bug(name) == name \in Bugs
====
