-- Written by packages/upgrade-tests/generate/0.18.0-r3.mjs --backend mysql. Do not edit.
CREATE TABLE `gnl_cache` (
  `key` varbinary(3072) NOT NULL,
  `value` longblob NOT NULL,
  `expires_at` bigint DEFAULT NULL,
  PRIMARY KEY (`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE `gnl_counters` (
  `key` varbinary(2560) NOT NULL,
  `field` varbinary(512) NOT NULL,
  `value` double NOT NULL,
  PRIMARY KEY (`key`,`field`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#0',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#0',_binary 'durLt1s',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#0',_binary 'durMs',168);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#0',_binary 'modelSteps',8);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#0',_binary 'runs',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#0',_binary 'tokens',120);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#0',_binary 'toolCalls',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#10',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#10',_binary 'durLt1s',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#10',_binary 'durMs',84);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#10',_binary 'modelSteps',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#10',_binary 'runs',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#10',_binary 'tokens',60);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#10',_binary 'toolCalls',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#11',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#11',_binary 'durLt1s',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#11',_binary 'durMs',84);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#11',_binary 'modelSteps',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#11',_binary 'runs',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#11',_binary 'tokens',60);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#11',_binary 'toolCalls',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#12',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#12',_binary 'durLt1s',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#12',_binary 'durMs',126);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#12',_binary 'modelSteps',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#12',_binary 'runs',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#12',_binary 'tokens',90);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#12',_binary 'toolCalls',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#13',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#13',_binary 'durLt1s',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#13',_binary 'durMs',168);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#13',_binary 'modelSteps',8);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#13',_binary 'runs',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#13',_binary 'tokens',120);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#13',_binary 'toolCalls',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#14',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#14',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#14',_binary 'durMs',42);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#14',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#14',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#14',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#14',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#15',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#15',_binary 'durLt1s',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#15',_binary 'durMs',126);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#15',_binary 'modelSteps',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#15',_binary 'runs',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#15',_binary 'tokens',90);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#15',_binary 'toolCalls',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#2',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#2',_binary 'durLt1s',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#2',_binary 'durMs',126);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#2',_binary 'modelSteps',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#2',_binary 'runs',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#2',_binary 'tokens',90);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#2',_binary 'toolCalls',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#3',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#3',_binary 'durLt1s',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#3',_binary 'durMs',84);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#3',_binary 'modelSteps',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#3',_binary 'runs',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#3',_binary 'tokens',60);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#3',_binary 'toolCalls',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#4',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#4',_binary 'durLt1s',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#4',_binary 'durMs',126);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#4',_binary 'modelSteps',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#4',_binary 'runs',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#4',_binary 'tokens',90);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#4',_binary 'toolCalls',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#5',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#5',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#5',_binary 'durMs',42);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#5',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#5',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#5',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#5',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#6',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#6',_binary 'durLt1s',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#6',_binary 'durMs',168);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#6',_binary 'modelSteps',8);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#6',_binary 'runs',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#6',_binary 'tokens',120);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#6',_binary 'toolCalls',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#7',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#7',_binary 'durLt1s',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#7',_binary 'durMs',252);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#7',_binary 'modelSteps',12);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#7',_binary 'runs',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#7',_binary 'tokens',180);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#7',_binary 'toolCalls',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#9',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#9',_binary 'durLt1s',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#9',_binary 'durMs',126);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#9',_binary 'modelSteps',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#9',_binary 'runs',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#9',_binary 'tokens',90);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:all#9',_binary 'toolCalls',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#0',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#0',_binary 'durLt1s',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#0',_binary 'durMs',168);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#0',_binary 'modelSteps',8);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#0',_binary 'runs',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#0',_binary 'tokens',120);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#0',_binary 'toolCalls',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#10',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#10',_binary 'durLt1s',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#10',_binary 'durMs',84);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#10',_binary 'modelSteps',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#10',_binary 'runs',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#10',_binary 'tokens',60);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#10',_binary 'toolCalls',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#11',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#11',_binary 'durLt1s',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#11',_binary 'durMs',84);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#11',_binary 'modelSteps',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#11',_binary 'runs',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#11',_binary 'tokens',60);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#11',_binary 'toolCalls',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#12',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#12',_binary 'durLt1s',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#12',_binary 'durMs',126);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#12',_binary 'modelSteps',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#12',_binary 'runs',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#12',_binary 'tokens',90);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#12',_binary 'toolCalls',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#13',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#13',_binary 'durLt1s',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#13',_binary 'durMs',168);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#13',_binary 'modelSteps',8);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#13',_binary 'runs',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#13',_binary 'tokens',120);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#13',_binary 'toolCalls',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#14',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#14',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#14',_binary 'durMs',42);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#14',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#14',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#14',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#14',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#15',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#15',_binary 'durLt1s',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#15',_binary 'durMs',126);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#15',_binary 'modelSteps',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#15',_binary 'runs',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#15',_binary 'tokens',90);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#15',_binary 'toolCalls',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#2',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#2',_binary 'durLt1s',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#2',_binary 'durMs',126);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#2',_binary 'modelSteps',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#2',_binary 'runs',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#2',_binary 'tokens',90);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#2',_binary 'toolCalls',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#3',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#3',_binary 'durLt1s',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#3',_binary 'durMs',84);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#3',_binary 'modelSteps',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#3',_binary 'runs',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#3',_binary 'tokens',60);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#3',_binary 'toolCalls',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#4',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#4',_binary 'durLt1s',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#4',_binary 'durMs',126);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#4',_binary 'modelSteps',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#4',_binary 'runs',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#4',_binary 'tokens',90);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#4',_binary 'toolCalls',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#5',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#5',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#5',_binary 'durMs',42);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#5',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#5',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#5',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#5',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#6',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#6',_binary 'durLt1s',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#6',_binary 'durMs',168);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#6',_binary 'modelSteps',8);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#6',_binary 'runs',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#6',_binary 'tokens',120);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#6',_binary 'toolCalls',4);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#7',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#7',_binary 'durLt1s',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#7',_binary 'durMs',252);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#7',_binary 'modelSteps',12);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#7',_binary 'runs',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#7',_binary 'tokens',180);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#7',_binary 'toolCalls',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#9',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#9',_binary 'durLt1s',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#9',_binary 'durMs',126);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#9',_binary 'modelSteps',6);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#9',_binary 'runs',3);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#9',_binary 'tokens',90);
INSERT INTO `gnl_counters` VALUES (_binary '__metrics__:d:2026-11-16#9',_binary 'toolCalls',3);
INSERT INTO `gnl_counters` VALUES (_binary '__usage__',_binary 'costUsd',0);
INSERT INTO `gnl_counters` VALUES (_binary '__usage__',_binary 'runs',-3);
INSERT INTO `gnl_counters` VALUES (_binary '__usage__',_binary 'tokens',-90);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#0',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#0',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#0',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#0',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#0',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#0',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#0',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#1',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#1',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#1',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#1',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#1',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#1',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#1',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#12',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#12',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#12',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#12',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#12',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#12',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#12',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#6',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#6',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#6',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#6',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#6',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#6',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#6',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#7',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#7',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#7',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#7',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#7',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#7',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:all#7',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#0',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#0',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#0',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#0',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#0',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#0',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#0',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#1',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#1',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#1',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#1',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#1',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#1',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#1',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#12',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#12',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#12',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#12',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#12',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#12',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#12',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#6',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#6',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#6',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#6',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#6',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#6',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#6',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#7',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#7',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#7',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#7',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#7',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#7',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__metrics__:d:2026-11-16#7',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__usage__',_binary 'costUsd',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__usage__',_binary 'runs',5);
INSERT INTO `gnl_counters` VALUES (_binary 'org:acme:__usage__',_binary 'tokens',150);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__metrics__:all#10',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__metrics__:all#10',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__metrics__:all#10',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__metrics__:all#10',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__metrics__:all#10',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__metrics__:all#10',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__metrics__:all#10',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__metrics__:d:2026-11-16#10',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__metrics__:d:2026-11-16#10',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__metrics__:d:2026-11-16#10',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__metrics__:d:2026-11-16#10',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__metrics__:d:2026-11-16#10',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__metrics__:d:2026-11-16#10',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__metrics__:d:2026-11-16#10',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__usage__',_binary 'costUsd',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__usage__',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:cfg:__usage__',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__metrics__:all#10',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__metrics__:all#10',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__metrics__:all#10',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__metrics__:all#10',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__metrics__:all#10',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__metrics__:all#10',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__metrics__:all#10',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__metrics__:d:2026-11-16#10',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__metrics__:d:2026-11-16#10',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__metrics__:d:2026-11-16#10',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__metrics__:d:2026-11-16#10',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__metrics__:d:2026-11-16#10',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__metrics__:d:2026-11-16#10',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__metrics__:d:2026-11-16#10',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__usage__',_binary 'costUsd',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__usage__',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:comp:__usage__',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__metrics__:all#10',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__metrics__:all#10',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__metrics__:all#10',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__metrics__:all#10',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__metrics__:all#10',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__metrics__:all#10',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__metrics__:all#10',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__metrics__:d:2026-11-16#10',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__metrics__:d:2026-11-16#10',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__metrics__:d:2026-11-16#10',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__metrics__:d:2026-11-16#10',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__metrics__:d:2026-11-16#10',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__metrics__:d:2026-11-16#10',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__metrics__:d:2026-11-16#10',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__usage__',_binary 'costUsd',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__usage__',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:lease:__usage__',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__metrics__:all#10',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__metrics__:all#10',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__metrics__:all#10',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__metrics__:all#10',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__metrics__:all#10',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__metrics__:all#10',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__metrics__:all#10',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__metrics__:d:2026-11-16#10',_binary 'costUsdMicros',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__metrics__:d:2026-11-16#10',_binary 'durLt1s',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__metrics__:d:2026-11-16#10',_binary 'durMs',45);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__metrics__:d:2026-11-16#10',_binary 'modelSteps',2);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__metrics__:d:2026-11-16#10',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__metrics__:d:2026-11-16#10',_binary 'tokens',30);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__metrics__:d:2026-11-16#10',_binary 'toolCalls',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__usage__',_binary 'costUsd',0);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__usage__',_binary 'runs',1);
INSERT INTO `gnl_counters` VALUES (_binary 'org:net:__usage__',_binary 'tokens',30);
CREATE TABLE `gnl_message_batches` (
  `thread_id` varbinary(1024) NOT NULL,
  `batch_key` varbinary(2048) NOT NULL,
  `seq_from` int NOT NULL,
  `seq_to` int NOT NULL,
  `ts` bigint NOT NULL,
  PRIMARY KEY (`thread_id`,`batch_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE `gnl_messages` (
  `thread_id` varbinary(1024) NOT NULL,
  `seq` int NOT NULL,
  `role` varbinary(64) NOT NULL,
  `text` longblob,
  `embedding` longblob,
  `metadata` longblob,
  `ts` bigint NOT NULL,
  `message` longblob NOT NULL,
  PRIMARY KEY (`thread_id`,`seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE `gnl_meta` (
  `k` varbinary(1024) NOT NULL,
  `v` longblob NOT NULL,
  PRIMARY KEY (`k`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT INTO `gnl_meta` VALUES (_binary 'schema_version',_binary '1');
CREATE TABLE `gnl_observations` (
  `thread_id` varbinary(1024) NOT NULL,
  `obs` longblob NOT NULL,
  PRIMARY KEY (`thread_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE `gnl_run_journal` (
  `key` varbinary(3072) NOT NULL,
  `run_id` varbinary(2048) DEFAULT NULL,
  `kind` varbinary(32) DEFAULT NULL,
  `suspended` tinyint(1) NOT NULL DEFAULT '0',
  `value` longblob NOT NULL,
  `created_at` bigint NOT NULL,
  `owner` varbinary(1024) DEFAULT NULL,
  `ord` bigint NOT NULL AUTO_INCREMENT,
  PRIMARY KEY (`key`),
  KEY `gnl_run_journal_ord` (`ord`),
  KEY `gnl_run_journal_run` (`run_id`,`created_at`),
  KEY `gnl_run_journal_owner` (`owner`,`key`(2000))
) ENGINE=InnoDB AUTO_INCREMENT=813 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT INTO `gnl_run_journal` VALUES (_binary 'F:m1:input',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225606886,\"prompt\":\"go\",\"messages\":null,\"system\":null,\"ownerKind\":\"unknown\",\"hash\":\"4667fec31fa17e94\",\"origin\":\"host\",\"_v\":2},\"meta\":{\"values\":{\"messages\":[\"undefined\"],\"system\":[\"undefined\"]},\"v\":1}}',1794225606872,NULL,709);
INSERT INTO `gnl_run_journal` VALUES (_binary 'F:m1:model:0',_binary 'F:m1',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"tool-call\",\"toolCallId\":\"c-0.gnl-jc4a2u4m-0-0\",\"toolName\":\"charge\",\"input\":\"{}\"}],\"finishReason\":{\"unified\":\"tool-calls\",\"raw\":\"tool-calls\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225606896,NULL,713);
INSERT INTO `gnl_run_journal` VALUES (_binary 'F:m1:model:1',_binary 'F:m1',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}],\"finishReason\":{\"unified\":\"stop\",\"raw\":\"stop\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225606928,NULL,718);
INSERT INTO `gnl_run_journal` VALUES (_binary 'F:m1:outcome',NULL,NULL,0,_binary '{\"json\":{\"status\":\"completed\",\"at\":1794798331168,\"attempt\":1794798331127}}',1794225606880,NULL,710);
INSERT INTO `gnl_run_journal` VALUES (_binary 'F:m1:proc:__gnl_model_claim:0',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225606899,\"reqHash\":\"d9faff5233e72c41\"}}',1794225606894,NULL,712);
INSERT INTO `gnl_run_journal` VALUES (_binary 'F:m1:proc:__gnl_model_claim:1',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225606931,\"reqHash\":\"1a87a6bfaec503b2\"}}',1794225606926,NULL,717);
INSERT INTO `gnl_run_journal` VALUES (_binary 'F:m1:proc:dup-charge-44136fa355b3678a',NULL,NULL,0,_binary '{\"json\":{\"firstToolCallId\":\"c-0.gnl-jc4a2u4m-0-0\",\"firstRunId\":\"F:m1\",\"at\":1794798331149}}',1794225606913,NULL,715);
INSERT INTO `gnl_run_journal` VALUES (_binary 'F:m1:tool:c-0.gnl-jc4a2u4m-0-0',_binary 'F:m1',_binary 'tool',0,_binary '{\"json\":{\"status\":\"succeeded\",\"output\":{\"ok\":1},\"argsHash\":\"44136fa355b3678a\",\"toolName\":\"charge\",\"idempotencyKey\":\"F:m1:c-0.gnl-jc4a2u4m-0-0\",\"resolvedToolCallIds\":[\"c-0.gnl-jc4a2u4m-0-0\"],\"resolvedBy\":[{\"runId\":\"F:m1\",\"toolCallId\":\"c-0.gnl-jc4a2u4m-0-0\"}],\"_v\":2}}',1794225606908,NULL,714);
INSERT INTO `gnl_run_journal` VALUES (_binary 'F:m1:usage-counted',NULL,NULL,0,_binary '{\"json\":true}',1794225606935,NULL,719);
INSERT INTO `gnl_run_journal` VALUES (_binary 'F:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225604437,NULL,617);
INSERT INTO `gnl_run_journal` VALUES (_binary 'L:m1:input',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225606837,\"prompt\":\"ASK\",\"messages\":null,\"system\":null,\"ownerKind\":\"unknown\",\"hash\":\"39f95e37bb5f31a0\",\"origin\":\"host\",\"_v\":2},\"meta\":{\"values\":{\"messages\":[\"undefined\"],\"system\":[\"undefined\"]},\"v\":1}}',1794225606823,NULL,702);
INSERT INTO `gnl_run_journal` VALUES (_binary 'L:m1:model:0',_binary 'L:m1',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"tool-call\",\"toolCallId\":\"c-0.gnl-7w1cr2ec-0-0\",\"toolName\":\"book\",\"input\":\"{}\"}],\"finishReason\":{\"unified\":\"tool-calls\",\"raw\":\"tool-calls\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225606847,NULL,706);
INSERT INTO `gnl_run_journal` VALUES (_binary 'L:m1:outcome',NULL,NULL,0,_binary '{\"json\":{\"status\":\"running\",\"at\":1794798331100,\"attempt\":1794798331099}}',1794225606831,NULL,703);
INSERT INTO `gnl_run_journal` VALUES (_binary 'L:m1:proc:__gnl_model_claim:0',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225606850,\"reqHash\":\"4ba84ade5a48a61b\"}}',1794225606845,NULL,705);
INSERT INTO `gnl_run_journal` VALUES (_binary 'L:m1:tool:c-0.gnl-7w1cr2ec-0-0',_binary 'L:m1',_binary 'tool',1,_binary '{\"json\":{\"status\":\"suspended\",\"output\":{\"__gnl_suspend\":{\"toolCallId\":\"c-0.gnl-7w1cr2ec-0-0\",\"toolName\":\"book\",\"args\":{},\"reason\":\"\'book\' requires explicit confirmation before it runs.\",\"kind\":\"confirm\",\"needs\":\"confirm\"}},\"toolName\":\"book\",\"idempotencyKey\":\"L:m1:c-0.gnl-7w1cr2ec-0-0\",\"_v\":2}}',1794225606855,NULL,707);
INSERT INTO `gnl_run_journal` VALUES (_binary 'L:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225604481,NULL,618);
INSERT INTO `gnl_run_journal` VALUES (_binary 'S:cfg:m:input',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225606984,\"prompt\":\"ASK\",\"messages\":null,\"system\":null,\"ownerKind\":\"unknown\",\"hash\":\"39f95e37bb5f31a0\",\"origin\":\"host\",\"_v\":2},\"meta\":{\"values\":{\"messages\":[\"undefined\"],\"system\":[\"undefined\"]},\"v\":1}}',1794225606970,NULL,723);
INSERT INTO `gnl_run_journal` VALUES (_binary 'S:cfg:m:model:0',_binary 'S:cfg:m',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"tool-call\",\"toolCallId\":\"c-0.gnl-3wszy0p5-0-0\",\"toolName\":\"book\",\"input\":\"{}\"}],\"finishReason\":{\"unified\":\"tool-calls\",\"raw\":\"tool-calls\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225606994,NULL,727);
INSERT INTO `gnl_run_journal` VALUES (_binary 'S:cfg:m:outcome',NULL,NULL,0,_binary '{\"json\":{\"status\":\"running\",\"at\":1794798331181,\"attempt\":1794798331181}}',1794225606978,NULL,724);
INSERT INTO `gnl_run_journal` VALUES (_binary 'S:cfg:m:proc:__gnl_model_claim:0',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225606997,\"reqHash\":\"4ba84ade5a48a61b\"}}',1794225606992,NULL,726);
INSERT INTO `gnl_run_journal` VALUES (_binary 'S:cfg:m:tool:c-0.gnl-3wszy0p5-0-0',_binary 'S:cfg:m',_binary 'tool',1,_binary '{\"json\":{\"status\":\"suspended\",\"output\":{\"__gnl_suspend\":{\"toolCallId\":\"c-0.gnl-3wszy0p5-0-0\",\"toolName\":\"book\",\"args\":{},\"reason\":\"\'book\' requires explicit confirmation before it runs.\",\"kind\":\"confirm\",\"needs\":\"confirm\"}},\"toolName\":\"book\",\"idempotencyKey\":\"S:cfg:m:c-0.gnl-3wszy0p5-0-0\",\"_v\":2}}',1794225607002,NULL,728);
INSERT INTO `gnl_run_journal` VALUES (_binary 'S:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225604525,NULL,619);
INSERT INTO `gnl_run_journal` VALUES (_binary '__metrics__done:F:m1',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225606946}}',1794225606947,NULL,720);
INSERT INTO `gnl_run_journal` VALUES (_binary '__metrics__done:a1:m2',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225607596}}',1794225607597,NULL,811);
INSERT INTO `gnl_run_journal` VALUES (_binary '__metrics__done:live1:m1',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225607142}}',1794225607143,NULL,748);
INSERT INTO `gnl_run_journal` VALUES (_binary '__metrics__done:q:swept2',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225607400}}',1794225607401,NULL,783);
INSERT INTO `gnl_run_journal` VALUES (_binary '__metrics__done:q:sweptlog',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225607498}}',1794225607499,NULL,797);
INSERT INTO `gnl_run_journal` VALUES (_binary '__metrics__run:F:m1',NULL,NULL,0,_binary '{\"json\":{\"runId\":\"F:m1\",\"status\":\"completed\",\"costUsd\":0,\"totalTokens\":30,\"modelSteps\":2,\"toolCalls\":1,\"startTs\":1794225606886,\"durationMs\":42,\"finalizedAt\":1794798331164}}',1794225606948,NULL,721);
INSERT INTO `gnl_run_journal` VALUES (_binary '__metrics__run:a1:m2',NULL,NULL,0,_binary '{\"json\":{\"runId\":\"a1:m2\",\"status\":\"completed\",\"costUsd\":0,\"totalTokens\":30,\"modelSteps\":2,\"toolCalls\":1,\"startTs\":1794225607536,\"durationMs\":42,\"finalizedAt\":1794798331507}}',1794225607598,NULL,812);
INSERT INTO `gnl_run_journal` VALUES (_binary '__metrics__run:live1:m1',NULL,NULL,0,_binary '{\"json\":{\"runId\":\"live1:m1\",\"status\":\"completed\",\"costUsd\":0,\"totalTokens\":30,\"modelSteps\":2,\"toolCalls\":1,\"startTs\":1794225607082,\"durationMs\":42,\"finalizedAt\":1794798331269}}',1794225607144,NULL,749);
INSERT INTO `gnl_run_journal` VALUES (_binary '__metrics__run:q:swept2',NULL,NULL,0,_binary '{\"json\":{\"runId\":\"q:swept2\",\"status\":\"completed\",\"costUsd\":0,\"totalTokens\":30,\"modelSteps\":2,\"toolCalls\":1,\"startTs\":1794225607340,\"durationMs\":42,\"finalizedAt\":1794798331401}}',1794225607402,NULL,784);
INSERT INTO `gnl_run_journal` VALUES (_binary '__metrics__run:q:sweptlog',NULL,NULL,0,_binary '{\"json\":{\"runId\":\"q:sweptlog\",\"status\":\"completed\",\"costUsd\":0,\"totalTokens\":30,\"modelSteps\":2,\"toolCalls\":1,\"startTs\":1794225607438,\"durationMs\":42,\"finalizedAt\":1794798331457}}',1794225607500,NULL,798);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a1:m1:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225604756,NULL,634);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a1:m2:input',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225607536,\"prompt\":\"go\",\"messages\":null,\"system\":null,\"ownerKind\":\"unknown\",\"hash\":\"4667fec31fa17e94\",\"origin\":\"host\",\"_v\":2},\"meta\":{\"values\":{\"messages\":[\"undefined\"],\"system\":[\"undefined\"]},\"v\":1}}',1794225607522,NULL,800);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a1:m2:model:0',_binary 'a1:m2',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"tool-call\",\"toolCallId\":\"c-0.gnl-240d2aqo-0-0\",\"toolName\":\"charge\",\"input\":\"{}\"}],\"finishReason\":{\"unified\":\"tool-calls\",\"raw\":\"tool-calls\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225607546,NULL,804);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a1:m2:model:1',_binary 'a1:m2',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}],\"finishReason\":{\"unified\":\"stop\",\"raw\":\"stop\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225607578,NULL,809);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a1:m2:outcome',NULL,NULL,0,_binary '{\"json\":{\"status\":\"completed\",\"at\":1794798331510,\"attempt\":1794798331472}}',1794225607530,NULL,801);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a1:m2:proc:__gnl_model_claim:0',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225607549,\"reqHash\":\"d9faff5233e72c41\"}}',1794225607544,NULL,803);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a1:m2:proc:__gnl_model_claim:1',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225607581,\"reqHash\":\"1a87a6bfaec503b2\"}}',1794225607576,NULL,808);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a1:m2:proc:dup-charge-44136fa355b3678a',NULL,NULL,0,_binary '{\"json\":{\"firstToolCallId\":\"c-0.gnl-240d2aqo-0-0\",\"firstRunId\":\"a1:m2\",\"at\":1794798331493}}',1794225607563,NULL,806);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a1:m2:tool:c-0.gnl-240d2aqo-0-0',_binary 'a1:m2',_binary 'tool',0,_binary '{\"json\":{\"status\":\"succeeded\",\"output\":{\"ok\":1},\"argsHash\":\"44136fa355b3678a\",\"toolName\":\"charge\",\"idempotencyKey\":\"a1:m2:c-0.gnl-240d2aqo-0-0\",\"resolvedToolCallIds\":[\"c-0.gnl-240d2aqo-0-0\"],\"resolvedBy\":[{\"runId\":\"a1:m2\",\"toolCallId\":\"c-0.gnl-240d2aqo-0-0\"}],\"_v\":2}}',1794225607558,NULL,805);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a1:m2:usage-counted',NULL,NULL,0,_binary '{\"json\":true}',1794225607585,NULL,810);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a1:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225604714,NULL,633);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a:b:c:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225604884,NULL,640);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a:b:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225604842,NULL,639);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a:bb:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225604926,NULL,641);
INSERT INTO `gnl_run_journal` VALUES (_binary 'a:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225604634,NULL,630);
INSERT INTO `gnl_run_journal` VALUES (_binary 'd1:m1:s1:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605135,NULL,650);
INSERT INTO `gnl_run_journal` VALUES (_binary 'd1:m1:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605093,NULL,649);
INSERT INTO `gnl_run_journal` VALUES (_binary 'd1:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605013,NULL,646);
INSERT INTO `gnl_run_journal` VALUES (_binary 'e:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605185,NULL,653);
INSERT INTO `gnl_run_journal` VALUES (_binary 'ev:1:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605227,NULL,654);
INSERT INTO `gnl_run_journal` VALUES (_binary 'invoice:outcome:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605271,NULL,655);
INSERT INTO `gnl_run_journal` VALUES (_binary 'live1:input',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225607033,\"prompt\":\"ASK\",\"messages\":null,\"system\":null,\"ownerKind\":\"unknown\",\"hash\":\"39f95e37bb5f31a0\",\"origin\":\"host\",\"_v\":2},\"meta\":{\"values\":{\"messages\":[\"undefined\"],\"system\":[\"undefined\"]},\"v\":1}}',1794225607019,NULL,730);
INSERT INTO `gnl_run_journal` VALUES (_binary 'live1:m1:input',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225607082,\"prompt\":\"go\",\"messages\":null,\"system\":null,\"ownerKind\":\"unknown\",\"hash\":\"4667fec31fa17e94\",\"origin\":\"host\",\"_v\":2},\"meta\":{\"values\":{\"messages\":[\"undefined\"],\"system\":[\"undefined\"]},\"v\":1}}',1794225607068,NULL,737);
INSERT INTO `gnl_run_journal` VALUES (_binary 'live1:m1:model:0',_binary 'live1:m1',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"tool-call\",\"toolCallId\":\"c-0.gnl-6d9golmf-0-0\",\"toolName\":\"charge\",\"input\":\"{}\"}],\"finishReason\":{\"unified\":\"tool-calls\",\"raw\":\"tool-calls\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225607092,NULL,741);
INSERT INTO `gnl_run_journal` VALUES (_binary 'live1:m1:model:1',_binary 'live1:m1',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}],\"finishReason\":{\"unified\":\"stop\",\"raw\":\"stop\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225607124,NULL,746);
INSERT INTO `gnl_run_journal` VALUES (_binary 'live1:m1:outcome',NULL,NULL,0,_binary '{\"json\":{\"status\":\"completed\",\"at\":1794798331273,\"attempt\":1794798331233}}',1794225607076,NULL,738);
INSERT INTO `gnl_run_journal` VALUES (_binary 'live1:m1:proc:__gnl_model_claim:0',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225607095,\"reqHash\":\"d9faff5233e72c41\"}}',1794225607090,NULL,740);
INSERT INTO `gnl_run_journal` VALUES (_binary 'live1:m1:proc:__gnl_model_claim:1',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225607127,\"reqHash\":\"1a87a6bfaec503b2\"}}',1794225607122,NULL,745);
INSERT INTO `gnl_run_journal` VALUES (_binary 'live1:m1:proc:dup-charge-44136fa355b3678a',NULL,NULL,0,_binary '{\"json\":{\"firstToolCallId\":\"c-0.gnl-6d9golmf-0-0\",\"firstRunId\":\"live1:m1\",\"at\":1794798331255}}',1794225607109,NULL,743);
INSERT INTO `gnl_run_journal` VALUES (_binary 'live1:m1:tool:c-0.gnl-6d9golmf-0-0',_binary 'live1:m1',_binary 'tool',0,_binary '{\"json\":{\"status\":\"succeeded\",\"output\":{\"ok\":1},\"argsHash\":\"44136fa355b3678a\",\"toolName\":\"charge\",\"idempotencyKey\":\"live1:m1:c-0.gnl-6d9golmf-0-0\",\"resolvedToolCallIds\":[\"c-0.gnl-6d9golmf-0-0\"],\"resolvedBy\":[{\"runId\":\"live1:m1\",\"toolCallId\":\"c-0.gnl-6d9golmf-0-0\"}],\"_v\":2}}',1794225607104,NULL,742);
INSERT INTO `gnl_run_journal` VALUES (_binary 'live1:m1:usage-counted',NULL,NULL,0,_binary '{\"json\":true}',1794225607131,NULL,747);
INSERT INTO `gnl_run_journal` VALUES (_binary 'live1:model:0',_binary 'live1',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"tool-call\",\"toolCallId\":\"c-0.gnl-9vg5phpl-0-0\",\"toolName\":\"book\",\"input\":\"{}\"}],\"finishReason\":{\"unified\":\"tool-calls\",\"raw\":\"tool-calls\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225607043,NULL,734);
INSERT INTO `gnl_run_journal` VALUES (_binary 'live1:outcome',NULL,NULL,0,_binary '{\"json\":{\"status\":\"running\",\"at\":1794798331206,\"attempt\":1794798331206}}',1794225607027,NULL,731);
INSERT INTO `gnl_run_journal` VALUES (_binary 'live1:proc:__gnl_model_claim:0',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225607046,\"reqHash\":\"4ba84ade5a48a61b\"}}',1794225607041,NULL,733);
INSERT INTO `gnl_run_journal` VALUES (_binary 'live1:tool:c-0.gnl-9vg5phpl-0-0',_binary 'live1',_binary 'tool',1,_binary '{\"json\":{\"status\":\"suspended\",\"output\":{\"__gnl_suspend\":{\"toolCallId\":\"c-0.gnl-9vg5phpl-0-0\",\"toolName\":\"book\",\"args\":{},\"reason\":\"\'book\' requires explicit confirmation before it runs.\",\"kind\":\"confirm\",\"needs\":\"confirm\"}},\"toolName\":\"book\",\"idempotencyKey\":\"live1:c-0.gnl-9vg5phpl-0-0\",\"_v\":2}}',1794225607051,NULL,735);
INSERT INTO `gnl_run_journal` VALUES (_binary 'n:comp:2:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605313,NULL,656);
INSERT INTO `gnl_run_journal` VALUES (_binary 'net:p1:s1:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605355,NULL,657);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:L:input',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225607182,\"prompt\":\"ASK\",\"messages\":null,\"system\":null,\"ownerKind\":\"unknown\",\"hash\":\"39f95e37bb5f31a0\",\"origin\":\"host\",\"_v\":2},\"meta\":{\"values\":{\"messages\":[\"undefined\"],\"system\":[\"undefined\"]},\"v\":1}}',1794225607168,NULL,751);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:L:m1:input',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225607235,\"prompt\":\"go\",\"messages\":null,\"system\":null,\"ownerKind\":\"unknown\",\"hash\":\"4667fec31fa17e94\",\"origin\":\"host\",\"_v\":2},\"meta\":{\"values\":{\"messages\":[\"undefined\"],\"system\":[\"undefined\"]},\"v\":1}}',1794225607221,NULL,758);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:L:m1:model:0',_binary 'org:acme:L:m1',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"tool-call\",\"toolCallId\":\"c-0.gnl-7w1cr2ec-0-0\",\"toolName\":\"charge\",\"input\":\"{}\"}],\"finishReason\":{\"unified\":\"tool-calls\",\"raw\":\"tool-calls\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225607246,NULL,762);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:L:m1:model:1',_binary 'org:acme:L:m1',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}],\"finishReason\":{\"unified\":\"stop\",\"raw\":\"stop\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225607280,NULL,767);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:L:m1:outcome',NULL,NULL,0,_binary '{\"json\":{\"status\":\"completed\",\"at\":1794798331354,\"attempt\":1794798331311}}',1794225607229,NULL,759);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:L:m1:proc:__gnl_model_claim:0',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225607249,\"reqHash\":\"d9faff5233e72c41\"}}',1794225607244,NULL,761);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:L:m1:proc:__gnl_model_claim:1',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225607283,\"reqHash\":\"1a87a6bfaec503b2\"}}',1794225607278,NULL,766);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:L:m1:proc:dup-charge-44136fa355b3678a',NULL,NULL,0,_binary '{\"json\":{\"firstToolCallId\":\"c-0.gnl-7w1cr2ec-0-0\",\"firstRunId\":\"L:m1\",\"at\":1794798331333}}',1794225607264,NULL,764);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:L:m1:tool:c-0.gnl-7w1cr2ec-0-0',_binary 'org:acme:L:m1',_binary 'tool',0,_binary '{\"json\":{\"status\":\"succeeded\",\"output\":{\"ok\":1},\"argsHash\":\"44136fa355b3678a\",\"toolName\":\"charge\",\"idempotencyKey\":\"org:acme:L:m1:c-0.gnl-7w1cr2ec-0-0\",\"resolvedToolCallIds\":[\"c-0.gnl-7w1cr2ec-0-0\"],\"resolvedBy\":[{\"runId\":\"L:m1\",\"toolCallId\":\"c-0.gnl-7w1cr2ec-0-0\"}],\"_v\":2}}',1794225607259,NULL,763);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:L:m1:usage-counted',NULL,NULL,0,_binary '{\"json\":true}',1794225607288,NULL,768);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:L:model:0',_binary 'org:acme:L',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"tool-call\",\"toolCallId\":\"c-0.gnl-2v2llfzg-0-0\",\"toolName\":\"book\",\"input\":\"{}\"}],\"finishReason\":{\"unified\":\"tool-calls\",\"raw\":\"tool-calls\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225607193,NULL,755);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:L:outcome',NULL,NULL,0,_binary '{\"json\":{\"status\":\"running\",\"at\":1794798331285,\"attempt\":1794798331285}}',1794225607176,NULL,752);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:L:proc:__gnl_model_claim:0',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225607196,\"reqHash\":\"4ba84ade5a48a61b\"}}',1794225607191,NULL,754);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:L:tool:c-0.gnl-2v2llfzg-0-0',_binary 'org:acme:L',_binary 'tool',1,_binary '{\"json\":{\"status\":\"suspended\",\"output\":{\"__gnl_suspend\":{\"toolCallId\":\"c-0.gnl-2v2llfzg-0-0\",\"toolName\":\"book\",\"args\":{},\"reason\":\"\'book\' requires explicit confirmation before it runs.\",\"kind\":\"confirm\",\"needs\":\"confirm\"}},\"toolName\":\"book\",\"idempotencyKey\":\"org:acme:L:c-0.gnl-2v2llfzg-0-0\",\"_v\":2}}',1794225607201,NULL,756);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:__metrics__done:L:m1',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225607301}}',1794225607302,NULL,769);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:__metrics__done:a',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225602847}}',1794225602848,NULL,405);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:__metrics__done:a:b',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225602954}}',1794225602955,NULL,419);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:__metrics__done:x',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225603061}}',1794225603062,NULL,433);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:__metrics__done:x:cfg:1',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225603168}}',1794225603169,NULL,447);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:__metrics__run:L:m1',NULL,NULL,0,_binary '{\"json\":{\"runId\":\"L:m1\",\"status\":\"completed\",\"costUsd\":0,\"totalTokens\":30,\"modelSteps\":2,\"toolCalls\":1,\"startTs\":1794225607235,\"durationMs\":45,\"finalizedAt\":1794798331350}}',1794225607303,NULL,770);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:__metrics__run:a',NULL,NULL,0,_binary '{\"json\":{\"runId\":\"a\",\"status\":\"completed\",\"costUsd\":0,\"totalTokens\":30,\"modelSteps\":2,\"toolCalls\":1,\"startTs\":1794225602781,\"durationMs\":45,\"finalizedAt\":1794798328448}}',1794225602849,NULL,406);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:__metrics__run:a:b',NULL,NULL,0,_binary '{\"json\":{\"runId\":\"a:b\",\"status\":\"completed\",\"costUsd\":0,\"totalTokens\":30,\"modelSteps\":2,\"toolCalls\":1,\"startTs\":1794225602888,\"durationMs\":45,\"finalizedAt\":1794798328518}}',1794225602956,NULL,420);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:__metrics__run:x',NULL,NULL,0,_binary '{\"json\":{\"runId\":\"x\",\"status\":\"completed\",\"costUsd\":0,\"totalTokens\":30,\"modelSteps\":2,\"toolCalls\":1,\"startTs\":1794225602995,\"durationMs\":45,\"finalizedAt\":1794798328590}}',1794225603063,NULL,434);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:__metrics__run:x:cfg:1',NULL,NULL,0,_binary '{\"json\":{\"runId\":\"x:cfg:1\",\"status\":\"completed\",\"costUsd\":0,\"totalTokens\":30,\"modelSteps\":2,\"toolCalls\":1,\"startTs\":1794225603102,\"durationMs\":45,\"finalizedAt\":1794798328656}}',1794225603170,NULL,448);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:a:b:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605463,NULL,659);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:a:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605425,NULL,658);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:x:cfg:1:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605571,NULL,661);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:acme:x:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605533,NULL,660);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:cfg:__metrics__done:k',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225604273}}',1794225604274,NULL,601);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:cfg:__metrics__run:k',NULL,NULL,0,_binary '{\"json\":{\"runId\":\"k\",\"status\":\"completed\",\"costUsd\":0,\"totalTokens\":30,\"modelSteps\":2,\"toolCalls\":1,\"startTs\":1794225604207,\"durationMs\":45,\"finalizedAt\":1794798329335}}',1794225604275,NULL,602);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:cfg:k:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605609,NULL,662);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:comp:__metrics__done:k',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225603275}}',1794225603276,NULL,461);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:comp:__metrics__run:k',NULL,NULL,0,_binary '{\"json\":{\"runId\":\"k\",\"status\":\"completed\",\"costUsd\":0,\"totalTokens\":30,\"modelSteps\":2,\"toolCalls\":1,\"startTs\":1794225603209,\"durationMs\":45,\"finalizedAt\":1794798328731}}',1794225603277,NULL,462);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:comp:k:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605647,NULL,663);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:lease:__metrics__done:k',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225604380}}',1794225604381,NULL,615);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:lease:__metrics__run:k',NULL,NULL,0,_binary '{\"json\":{\"runId\":\"k\",\"status\":\"completed\",\"costUsd\":0,\"totalTokens\":30,\"modelSteps\":2,\"toolCalls\":1,\"startTs\":1794225604314,\"durationMs\":45,\"finalizedAt\":1794798329390}}',1794225604382,NULL,616);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:lease:k:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605685,NULL,664);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:net:__metrics__done:k',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225603382}}',1794225603383,NULL,475);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:net:__metrics__run:k',NULL,NULL,0,_binary '{\"json\":{\"runId\":\"k\",\"status\":\"completed\",\"costUsd\":0,\"totalTokens\":30,\"modelSteps\":2,\"toolCalls\":1,\"startTs\":1794225603316,\"durationMs\":45,\"finalizedAt\":1794798328789}}',1794225603384,NULL,476);
INSERT INTO `gnl_run_journal` VALUES (_binary 'org:net:k:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605723,NULL,665);
INSERT INTO `gnl_run_journal` VALUES (_binary 'p:output:7:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605765,NULL,666);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605845,NULL,669);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:swept2:input',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225607340,\"prompt\":\"go\",\"messages\":null,\"system\":null,\"ownerKind\":\"unknown\",\"hash\":\"4667fec31fa17e94\",\"origin\":\"host\",\"_v\":2},\"meta\":{\"values\":{\"messages\":[\"undefined\"],\"system\":[\"undefined\"]},\"v\":1}}',1794225607326,NULL,772);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:swept2:model:0',_binary 'q:swept2',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"tool-call\",\"toolCallId\":\"c-0.gnl-3emakdtj-0-0\",\"toolName\":\"charge\",\"input\":\"{}\"}],\"finishReason\":{\"unified\":\"tool-calls\",\"raw\":\"tool-calls\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225607350,NULL,776);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:swept2:model:1',_binary 'q:swept2',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}],\"finishReason\":{\"unified\":\"stop\",\"raw\":\"stop\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225607382,NULL,781);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:swept2:outcome',NULL,NULL,0,_binary '{\"json\":{\"status\":\"completed\",\"at\":1794798331405,\"attempt\":1794798331365}}',1794225607334,NULL,773);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:swept2:proc:__gnl_model_claim:0',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225607353,\"reqHash\":\"d9faff5233e72c41\"}}',1794225607348,NULL,775);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:swept2:proc:__gnl_model_claim:1',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225607385,\"reqHash\":\"1a87a6bfaec503b2\"}}',1794225607380,NULL,780);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:swept2:proc:dup-charge-44136fa355b3678a',NULL,NULL,0,_binary '{\"json\":{\"firstToolCallId\":\"c-0.gnl-3emakdtj-0-0\",\"firstRunId\":\"q:swept2\",\"at\":1794798331386}}',1794225607367,NULL,778);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:swept2:tool:c-0.gnl-3emakdtj-0-0',_binary 'q:swept2',_binary 'tool',0,_binary '{\"json\":{\"status\":\"succeeded\",\"output\":{\"ok\":1},\"argsHash\":\"44136fa355b3678a\",\"toolName\":\"charge\",\"idempotencyKey\":\"q:swept2:c-0.gnl-3emakdtj-0-0\",\"resolvedToolCallIds\":[\"c-0.gnl-3emakdtj-0-0\"],\"resolvedBy\":[{\"runId\":\"q:swept2\",\"toolCallId\":\"c-0.gnl-3emakdtj-0-0\"}],\"_v\":2}}',1794225607362,NULL,777);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:swept2:usage-counted',NULL,NULL,0,_binary '{\"json\":true}',1794225607389,NULL,782);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:swept:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605887,NULL,670);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:sweptlog:input',NULL,NULL,0,_binary '{\"json\":{\"at\":1794225607438,\"prompt\":\"go\",\"messages\":null,\"system\":null,\"ownerKind\":\"unknown\",\"hash\":\"4667fec31fa17e94\",\"origin\":\"host\",\"_v\":2},\"meta\":{\"values\":{\"messages\":[\"undefined\"],\"system\":[\"undefined\"]},\"v\":1}}',1794225607424,NULL,786);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:sweptlog:model:0',_binary 'q:sweptlog',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"tool-call\",\"toolCallId\":\"c-0.gnl-3rlidvpr-0-0\",\"toolName\":\"charge\",\"input\":\"{}\"}],\"finishReason\":{\"unified\":\"tool-calls\",\"raw\":\"tool-calls\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225607448,NULL,790);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:sweptlog:model:1',_binary 'q:sweptlog',_binary 'model',0,_binary '{\"json\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}],\"finishReason\":{\"unified\":\"stop\",\"raw\":\"stop\"},\"usage\":{\"inputTokens\":{\"total\":10,\"noCache\":10},\"outputTokens\":{\"total\":5,\"text\":5}},\"warnings\":[],\"configuredModelId\":\"mock\",\"_v\":2}}',1794225607480,NULL,795);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:sweptlog:outcome',NULL,NULL,0,_binary '{\"json\":{\"status\":\"completed\",\"at\":1794798331460,\"attempt\":1794798331416}}',1794225607432,NULL,787);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:sweptlog:proc:__gnl_model_claim:0',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225607451,\"reqHash\":\"d9faff5233e72c41\"}}',1794225607446,NULL,789);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:sweptlog:proc:__gnl_model_claim:1',NULL,NULL,0,_binary '{\"json\":{\"status\":\"succeeded\",\"startedAt\":1794225607483,\"reqHash\":\"1a87a6bfaec503b2\"}}',1794225607478,NULL,794);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:sweptlog:proc:dup-charge-44136fa355b3678a',NULL,NULL,0,_binary '{\"json\":{\"firstToolCallId\":\"c-0.gnl-3rlidvpr-0-0\",\"firstRunId\":\"q:sweptlog\",\"at\":1794798331438}}',1794225607465,NULL,792);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:sweptlog:tool:c-0.gnl-3rlidvpr-0-0',_binary 'q:sweptlog',_binary 'tool',0,_binary '{\"json\":{\"status\":\"succeeded\",\"output\":{\"ok\":1},\"argsHash\":\"44136fa355b3678a\",\"toolName\":\"charge\",\"idempotencyKey\":\"q:sweptlog:c-0.gnl-3rlidvpr-0-0\",\"resolvedToolCallIds\":[\"c-0.gnl-3rlidvpr-0-0\"],\"resolvedBy\":[{\"runId\":\"q:sweptlog\",\"toolCallId\":\"c-0.gnl-3rlidvpr-0-0\"}],\"_v\":2}}',1794225607460,NULL,791);
INSERT INTO `gnl_run_journal` VALUES (_binary 'q:sweptlog:usage-counted',NULL,NULL,0,_binary '{\"json\":true}',1794225607487,NULL,796);
INSERT INTO `gnl_run_journal` VALUES (_binary 'r:input:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605931,NULL,671);
INSERT INTO `gnl_run_journal` VALUES (_binary 's:lock:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225605973,NULL,672);
INSERT INTO `gnl_run_journal` VALUES (_binary 'tool:abc:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225606017,NULL,673);
INSERT INTO `gnl_run_journal` VALUES (_binary 'u:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225606097,NULL,676);
INSERT INTO `gnl_run_journal` VALUES (_binary 'u:task-spec:1:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225606139,NULL,677);
INSERT INTO `gnl_run_journal` VALUES (_binary 'v:sugg:1:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225606261,NULL,681);
INSERT INTO `gnl_run_journal` VALUES (_binary 'v:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225606219,NULL,680);
INSERT INTO `gnl_run_journal` VALUES (_binary 'w:comp:2:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225606389,NULL,687);
INSERT INTO `gnl_run_journal` VALUES (_binary 'w:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225606347,NULL,686);
INSERT INTO `gnl_run_journal` VALUES (_binary 'wf:p1:c1:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225606431,NULL,688);
INSERT INTO `gnl_run_journal` VALUES (_binary 'x:cfg:1:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225606553,NULL,692);
INSERT INTO `gnl_run_journal` VALUES (_binary 'x:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225606511,NULL,691);
INSERT INTO `gnl_run_journal` VALUES (_binary 'y:fire:1:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225606675,NULL,696);
INSERT INTO `gnl_run_journal` VALUES (_binary 'y:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225606633,NULL,695);
INSERT INTO `gnl_run_journal` VALUES (_binary 'z:lease:9:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225606797,NULL,700);
INSERT INTO `gnl_run_journal` VALUES (_binary 'z:swept',NULL,NULL,0,_binary '{\"json\":{\"at\":1794229204393}}',1794225606755,NULL,699);
CREATE TABLE `gnl_runs` (
  `run_id` varbinary(2048) NOT NULL,
  `model_steps` int NOT NULL DEFAULT '0',
  `tool_calls` int NOT NULL DEFAULT '0',
  `suspended_count` int NOT NULL DEFAULT '0',
  `outcome` varbinary(32) DEFAULT NULL,
  `status` varbinary(32) NOT NULL,
  `created_at` bigint NOT NULL,
  `updated_at` bigint NOT NULL,
  `thread_id` varbinary(1000) DEFAULT NULL,
  `resource_id` varbinary(1000) DEFAULT NULL,
  PRIMARY KEY (`run_id`),
  KEY `gnl_runs_updated` (`updated_at`,`run_id`),
  KEY `gnl_runs_created` (`created_at`,`run_id`),
  KEY `gnl_runs_status` (`status`,`created_at`,`run_id`),
  KEY `gnl_runs_resource` (`resource_id`,`created_at`,`run_id`),
  KEY `gnl_runs_thread` (`thread_id`,`created_at`,`run_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT INTO `gnl_runs` VALUES (_binary 'F:m1',2,1,0,NULL,_binary 'completed',1794225606873,1794225606954,NULL,_binary '');
INSERT INTO `gnl_runs` VALUES (_binary 'L:m1',1,1,1,_binary 'running',_binary 'suspended',1794225606824,1794225606856,NULL,_binary '');
INSERT INTO `gnl_runs` VALUES (_binary 'S:cfg:m',1,1,1,_binary 'running',_binary 'suspended',1794225606971,1794225607003,NULL,_binary '');
INSERT INTO `gnl_runs` VALUES (_binary 'a1:m2',2,1,0,NULL,_binary 'completed',1794225607523,1794225607604,NULL,_binary '');
INSERT INTO `gnl_runs` VALUES (_binary 'live1',1,1,1,_binary 'running',_binary 'suspended',1794225607020,1794225607052,NULL,_binary '');
INSERT INTO `gnl_runs` VALUES (_binary 'live1:m1',2,1,0,NULL,_binary 'completed',1794225607069,1794225607150,NULL,_binary '');
INSERT INTO `gnl_runs` VALUES (_binary 'org:acme:L',1,1,1,_binary 'running',_binary 'suspended',1794225607169,1794225607202,NULL,_binary '');
INSERT INTO `gnl_runs` VALUES (_binary 'org:acme:L:m1',2,1,0,NULL,_binary 'completed',1794225607222,1794225607309,NULL,_binary '');
INSERT INTO `gnl_runs` VALUES (_binary 'q:swept2',2,1,0,NULL,_binary 'completed',1794225607327,1794225607408,NULL,_binary '');
INSERT INTO `gnl_runs` VALUES (_binary 'q:sweptlog',2,1,0,NULL,_binary 'completed',1794225607425,1794225607506,NULL,_binary '');
CREATE TABLE `gnl_threads` (
  `id` varbinary(1024) NOT NULL,
  `resource_id` varbinary(1024) NOT NULL,
  `title` longblob,
  `parent_thread_id` varbinary(1024) DEFAULT NULL,
  `metadata` longblob,
  `created_at` bigint NOT NULL,
  `updated_at` bigint NOT NULL,
  `deleted_at` bigint DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `gnl_threads_res` (`resource_id`,`updated_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE `gnl_vectors` (
  `id` varbinary(3072) NOT NULL,
  `text` longblob NOT NULL,
  `embedding` longblob NOT NULL,
  `metadata` longblob,
  `namespace` varbinary(1024) DEFAULT NULL,
  `owner` varbinary(1024) DEFAULT NULL,
  `shared` tinyint(1) DEFAULT NULL,
  `created_at` bigint NOT NULL,
  `doc` varbinary(3072) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `gnl_vectors_doc` (`doc`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE `gnl_work_kv` (
  `key` varbinary(3072) NOT NULL,
  `value` longblob NOT NULL,
  PRIMARY KEY (`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE `gnl_work_log` (
  `ns` varbinary(1024) NOT NULL,
  `id` varbinary(2048) NOT NULL,
  `payload` longblob NOT NULL,
  `ts` bigint NOT NULL,
  `seq` bigint NOT NULL DEFAULT '0',
  `ord` bigint NOT NULL AUTO_INCREMENT,
  PRIMARY KEY (`ns`,`id`),
  KEY `gnl_work_log_ord` (`ord`),
  KEY `gnl_work_log_ns` (`ns`,`ts`),
  KEY `gnl_work_log_seq` (`ns`,`seq`,`ts`,`id`(2000))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE `gnl_work_ready` (
  `rset` varbinary(255) NOT NULL,
  `id` varbinary(2048) NOT NULL,
  `ns` varbinary(1024) NOT NULL,
  `kind` varbinary(1024) NOT NULL,
  `not_before` bigint NOT NULL,
  `rnk` double NOT NULL,
  `seq` bigint NOT NULL AUTO_INCREMENT,
  `hold` varbinary(255) DEFAULT NULL,
  `hproc` varbinary(255) DEFAULT NULL,
  `hat` bigint DEFAULT NULL,
  `httl` bigint DEFAULT NULL,
  PRIMARY KEY (`rset`,`id`),
  KEY `gnl_work_ready_seq` (`seq`),
  KEY `gnl_work_ready_take` (`rset`,`rnk`,`seq`),
  KEY `gnl_work_ready_ns` (`rset`,`ns`,`rnk`),
  KEY `gnl_work_ready_id` (`id`),
  KEY `gnl_work_ready_held` (`rset`,`hold`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE `gnl_work_ready_lane` (
  `rset` varbinary(255) NOT NULL,
  `ns` varbinary(1024) NOT NULL,
  PRIMARY KEY (`rset`,`ns`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE `gnl_work_seq` (
  `ns` varbinary(1024) NOT NULL,
  `seq` bigint NOT NULL,
  PRIMARY KEY (`ns`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE `gnl_working_memory` (
  `scope_id` varbinary(3072) NOT NULL,
  `data` longblob NOT NULL,
  `updated_at` bigint NOT NULL,
  PRIMARY KEY (`scope_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
