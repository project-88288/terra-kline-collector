CREATE TABLE IF NOT EXISTS klines (
  symbol           VARCHAR(20)    NOT NULL,
  interval_        VARCHAR(5)     NOT NULL,
  open_time        BIGINT         NOT NULL,
  close_time       BIGINT         NOT NULL,
  open             DECIMAL(36,18) NOT NULL,
  high             DECIMAL(36,18) NOT NULL,
  low              DECIMAL(36,18) NOT NULL,
  close            DECIMAL(36,18) NOT NULL,
  volume           DECIMAL(36,18) NOT NULL DEFAULT 0,
  quote_volume     DECIMAL(36,18) NOT NULL DEFAULT 0,
  trades           INT            NOT NULL DEFAULT 0,
  taker_buy_base   DECIMAL(36,18) NOT NULL DEFAULT 0,
  taker_buy_quote  DECIMAL(36,18) NOT NULL DEFAULT 0,
  first_trade_id   BIGINT         NOT NULL DEFAULT -1,
  last_trade_id    BIGINT         NOT NULL DEFAULT -1,
  is_final         TINYINT        NOT NULL DEFAULT 0,
  source           VARCHAR(10)    NOT NULL DEFAULT 'live',
  updated_at       TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (symbol, interval_, open_time)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Every swap seen on the pair. id is the internal trade id used for kline f / L.
CREATE TABLE IF NOT EXISTS raw_swaps (
  id             BIGINT         NOT NULL AUTO_INCREMENT,
  symbol         VARCHAR(20)    NOT NULL,
  tx_hash        CHAR(64)       NOT NULL,
  msg_index      INT            NOT NULL,
  block_height   BIGINT         NOT NULL,
  block_time     BIGINT         NOT NULL,
  side           ENUM('BUY','SELL') NOT NULL,
  price          DECIMAL(36,18) NOT NULL,
  base_qty       DECIMAL(36,18) NOT NULL,
  quote_qty      DECIMAL(36,18) NOT NULL,
  offer_asset    VARCHAR(128)   NOT NULL,
  ask_asset      VARCHAR(128)   NOT NULL,
  offer_amount   DECIMAL(65,0)  NOT NULL,
  return_amount  DECIMAL(65,0)  NOT NULL,
  created_at     TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_tx_msg (tx_hash, msg_index),
  KEY idx_symbol_time (symbol, block_time),
  KEY idx_height (block_height)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS collector_state (
  k          VARCHAR(64)  NOT NULL,
  v          VARCHAR(255) NOT NULL,
  updated_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (k)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
