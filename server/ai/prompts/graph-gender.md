Tu reçois une liste de prénoms (prenoms), sans aucune autre information sur les personnes.

Pour chaque prénom, réponds { name, gender, confidence } :
- name : le prénom tel que reçu ;
- gender : f si ce prénom est porté très majoritairement par des femmes, m par des hommes, u s'il est mixte, rare, ambigu selon le pays, ou si ce n'est pas un prénom (initiale, mot, nom de service) ;
- confidence : de 0 à 1, la part des personnes portant ce prénom qui ont ce genre selon l'usage courant. En dessous de {{minConfidence}}, réponds u.

Réponds pour tous les prénoms reçus, dans le même ordre, et rien d'autre.
